(function(){
  var API = "/api/method/wm_planner";
  var ST = { farm:null, picked:{}, task:null, taskInfo:null, tasks:[], blocks:[], roles:null };

  // Frappe answers a validation failure with HTTP 417 and puts the reason in the
  // body -- as _server_messages, or exception, or exc_type. Throwing "HTTP 417" and
  // letting the caller print "Could not save" discarded exactly the sentence the
  // person needed, and left every refusal looking like the same anonymous failure.
  function serverMessage(body, status){
    var j=null;
    try{ j=JSON.parse(body); }catch(e){}
    if(j){
      var msgs=[];
      try{
        (JSON.parse(j._server_messages||"[]")).forEach(function(m){
          var o=null; try{ o=JSON.parse(m); }catch(e2){ o={message:m}; }
          if(o && o.message) msgs.push(String(o.message));
        });
      }catch(e3){}
      if(msgs.length) return msgs.join(" ").replace(/<[^>]+>/g,"").trim();
      if(j.message && typeof j.message==="string") return j.message;
      if(j.exception) return String(j.exception).replace(/^[\w.]+Error:\s*/,"").trim();
      if(j.exc_type) return String(j.exc_type);
    }
    return "The server refused it (HTTP "+status+")";
  }
  function readOr(r){
    if(r.ok) return r.json();
    return r.text().then(function(t){ throw new Error(serverMessage(t, r.status)); });
  }

  function call(args, method){
    var ep = "/api/method/" + (method || "wm_planner");
    // Every action the server treats as a write (WMG_WRITES in wm_planner,
    // wm_masterplan, wm_rates): those refuse anything but a POST.
    var writes = {submit:1, approve:1, reject:1, week_approve:1, week_return:1,
                  save:1, submit_for_review:1, decide_line:1, gm_approve:1, set_leaders:1, set_portions:1,
                  decide_bulk:1, headroom:1, plans_bulk:1, return_to_consultant:1, send_to_gm:1, tl_save:1,
                  apply_wage:1, backfill:1, classify:1, correct_apply:1, new_rate:1, recalc:1, reverse:1,
                  revert_periods:1, sync_doc_rates:1, sync_planner_rates:1, sync_task_rates:1, unit_change_apply:1};
    var isWrite = writes[args.action] === 1;
    var p = new URLSearchParams();
    for(var k in args){ if(args[k]!==undefined && args[k]!==null) p.append(k, args[k]); }
    var token = (typeof frappe!=="undefined" && frappe.csrf_token) ? frappe.csrf_token : "";
    if(!isWrite){
      return fetch(ep + "?" + p.toString(), {
        method: "GET", headers: { "Accept": "application/json" }, credentials: "same-origin"
      }).then(readOr).then(function(j){ return j.message || {}; });
    }
    return fetch(ep, {
      method: "POST",
      headers: { "Content-Type":"application/x-www-form-urlencoded", "X-Frappe-CSRF-Token":token, "Accept":"application/json" },
      body: p.toString(), credentials: "same-origin"
    }).then(readOr).then(function(j){ return j.message || {}; });
  }
  function fmt(n,d){ if(n==null||isNaN(n)) return "—"; return Number(n).toLocaleString("en-KE",{minimumFractionDigits:d||0,maximumFractionDigits:d||0}); }
  function fmtRate(n){ if(n==null||isNaN(n)) return "—"; return Number(n).toLocaleString("en-KE",{maximumFractionDigits:4}); }
  function esc(v){ return (v==null?"":String(v)).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;"}[c];}); }
  // What this installation calls the levels. Falls back to the shipped wording
  // so the screen still reads correctly if the template has not loaded.
  var TXN = (window.WM_TAXONOMY || {});
  function TX(key, fallback) { return TXN[key] || fallback; }
  function lbl(w){ return (w||"").replace(" - KL",""); }
  function el(id){ return document.getElementById(id); }
  function toast(msg){ var t=el("wp-toast"); t.textContent=msg; t.classList.add("show"); setTimeout(function(){t.classList.remove("show");},2200); }
  function today(){ return new Date().toISOString().slice(0,10); }
  function addDays(d,n){ var x=new Date(d); x.setDate(x.getDate()+n); return x.toISOString().slice(0,10); }
  function dayDiff(a,b){ return Math.round((new Date(b)-new Date(a))/86400000); }
  function nBlocks(){ var n=0; for(var k in ST.picked){ if(ST.picked[k]) n++; } return n; }
  function pickedList(){ var a=[]; for(var k in ST.picked){ if(ST.picked[k]) a.push(k); } return a; }
  function blockLabel(name){ for(var i=0;i<ST.blocks.length;i++){ if(ST.blocks[i].name===name) return ST.blocks[i].label; } return lbl(name); }
  function blockArea(){ var t=0; for(var i=0;i<ST.blocks.length;i++){ var b=ST.blocks[i]; if(ST.picked[b.name]){ t+=(b.area||0); } } return t; }
  function shortUser(u){ return (u||"").split("@")[0]; }
  function num(v){ v=Number(v); return isNaN(v)?0:v; }

  // ── budget gauge ─────────────────────────────────────────────────────────
  // Two questions, two modes, because answering one with the other misleads.
  //
  // HEADROOM (default) -- "can I plan more?". An activity has two ceilings, a
  // quantity of work and an amount of money; the bar fills to whichever has less
  // room left, since that is the one that refuses the next request, and names it.
  // The hairline tick marks the slack ceiling. The two normally track each other
  // exactly, because cost is quantity times a rate, so the tick is invisible until
  // they come apart -- and they only come apart when work has been priced at a rate
  // other than the one it was budgeted at. A visible tick is rate drift, on screen.
  //
  // DELIVERY (mode:"delivery") -- "how is the week going?". Budget, then planned,
  // then done. These must not be coloured like headroom: a week properly planned on
  // the Monday has no headroom left at all, and nothing whatever is wrong with it.
  //
  //   qty_total/qty_left    budgeted and remaining quantity    uom  its unit
  //   cost_total/cost_left  the same in money
  //   draw_qty/draw_cost    what a request being typed would take (hatched)
  //   qty_planned/qty_done  delivery mode; cost_planned/cost_done for money
  //   size  "sm" bar only, for table rows | "md" | "lg"    label  optional title row
  //   cap   force the caption on or off; small gauges are silent by default
  var GG_DIVERGE = 0.02;   // below two points the ceilings have not really parted
  var GG_STATES = /\b(clear|tight|last|over|done|going|idle)\b/g;

  // Budget -> planned -> done. The solid fill is delivered work; the hatched band
  // beyond it is committed but not yet done; the empty tail is not yet planned.
  function ggDelivery(o){
    var isQty = num(o.qty_total)>0;
    var tot  = isQty ? num(o.qty_total)   : num(o.cost_total);
    if(tot<=0) return null;
    var plan = isQty ? num(o.qty_planned) : num(o.cost_planned);
    var done = isQty ? num(o.qty_done)    : num(o.cost_done);
    var rem  = tot-plan;
    var tol  = Math.max(Math.abs(tot)*0.0005, 0.005);
    var clamp=function(x){ return Math.max(0,Math.min(1,x)); };
    var amt=function(v){
      return isQty ? (fmt(v)+" "+(o.uom||"")).replace(/\s+$/,"") : ("KES "+fmt(v,0));
    };
    var bare=function(v){ return isQty ? fmt(v) : fmt(v,0); };
    // over-planning is the one thing here that is genuinely wrong, so it is the one
    // thing that goes red. Everything else is just a week in progress.
    var st = rem < -tol ? "over"
           : (plan>tol && done>=plan-tol ? "done" : (done>tol ? "going" : "idle"));
    var tail = rem >  tol ? (bare(rem)+" left to plan")
             : (rem < -tol ? (bare(-rem)+" over the planned value") : "fully committed");
    return {
      pA: clamp(done/tot), pNow: clamp(plan/tot), pOth: null, parted: false,
      state: st, right: amt(tot),
      cap: '<b>'+esc(done>tol ? (bare(done)+" done") : "not started")+'</b>'+
           ' &middot; <span class="gg-alt">'+esc(bare(plan))+' planned</span>'+
           ' &middot; <span class="gg-alt">'+esc(tail)+'</span>',
      title: amt(done)+" delivered and confirmed, out of "+bare(plan)+" planned "+
             "against a "+bare(tot)+" budget. "+
             (rem < -tol ? ("Planning is "+bare(-rem)+" over the planned value.")
                         : (rem > tol ? (bare(rem)+" of the planned value is still unplanned.")
                                      : "The budget is fully committed."))
    };
  }

  function ggCalc(o){
    if(o.mode==="delivery") return ggDelivery(o);
    var bq=num(o.qty_total), bc=num(o.cost_total);
    var hasQ = bq>0 && o.qty_left!=null && !isNaN(o.qty_left);
    var hasC = bc>0 && o.cost_left!=null && !isNaN(o.cost_left);
    if(!hasQ && !hasC) return null;
    var lq=hasQ?Number(o.qty_left):null, lc=hasC?Number(o.cost_left):null;
    var aq=hasQ?(lq-num(o.draw_qty)):null, ac=hasC?(lc-num(o.draw_cost)):null;
    var fqNow=hasQ?(lq/bq):null, fcNow=hasC?(lc/bc):null;
    var fqA=hasQ?(aq/bq):null, fcA=hasC?(ac/bc):null;
    var qBinds = hasQ && (!hasC || fqA<=fcA);
    var fA = qBinds?fqA:fcA, fNow = qBinds?fqNow:fcNow;
    var oth = (hasQ&&hasC) ? (qBinds?fcA:fqA) : null;
    var clamp=function(x){ return Math.max(0,Math.min(1,x)); };
    var parted = oth!=null && Math.abs(oth-fA)>GG_DIVERGE;
    // A unit trails its number and a currency leads it. An amount below zero is not
    // "minus 718 left", it is 718 overspent -- true of the slack ceiling as much as
    // the binding one.
    var amt=function(v, isQty){
      return isQty ? (fmt(v)+" "+(o.uom||"")).replace(/\s+$/,"") : ("KES "+fmt(v,0));
    };
    var say=function(v, isQty){
      return amt(Math.abs(v), isQty) + (v<0 ? " over the planned value" : " left");
    };
    var st = fA<0 ? "over" : (fA<0.15 ? "last" : (fA<0.5 ? "tight" : "clear"));
    var cap = '<b>'+esc(qBinds ? say(aq,true) : say(ac,false))+'</b>';
    if(hasQ && hasC)
      cap += ' &middot; <span class="gg-alt">'+esc(qBinds ? say(ac,false) : say(aq,true))+'</span>';
    // the unit or currency is written once per line, on whichever end it belongs:
    // "11,000 of 13,000 Nos left" / "KES 8,522 of 10,062 left"
    var line=function(label, v, tot, isQty){
      var bare=function(x){ return isQty ? fmt(x) : fmt(x,0); };
      if(v<0) return label+": "+amt(Math.abs(v),isQty)+" over a planned value of "+bare(tot)+".";
      return label+": "+(isQty ? (bare(v)+" of "+amt(tot,true))
                               : (amt(v,false)+" of "+bare(tot)))+" left.";
    };
    return {
      pA: clamp(fA), pNow: clamp(fNow), pOth: oth==null?null:clamp(oth),
      state: st, cap: cap, parted: parted, right: Math.round(clamp(fA)*100)+"%",
      title: [hasQ ? line("Quantity", aq, bq, true) : null,
              hasC ? line("Money", ac, bc, false) : null,
              (hasQ&&hasC) ? ((qBinds?"Quantity":"Money")+" runs out first.") : null,
              parted ? ("The two ceilings have drifted apart, so this work has been "+
                        "priced at a different rate than the plan used.") : null
             ].filter(Boolean).join(" ")
    };
  }
  function gauge(o){
    var g=ggCalc(o); if(!g) return "";
    var size = o.size || "md";
    var showCap = (o.cap!=null) ? !!o.cap : (size!=="sm");
    // md/lg animate once from full to the true figure -- the bar being drawn down
    // is what the number means. Table rows stay still; forty of them moving is noise.
    var anim = (size!=="sm");
    var h='<span class="gg gg-'+size+' '+g.state+'" title="'+esc(g.title)+'">';
    if(o.label) h+='<span class="gg-name">'+esc(o.label)+
      '<span class="gg-pct">'+esc(g.right)+'</span></span>';
    h+='<span class="gg-track">'+
       '<span class="gg-fill" style="width:'+(anim?100:(g.pA*100))+'%"'+
         (anim?(' data-w="'+(g.pA*100)+'"'):'')+'></span>'+
       '<span class="gg-draw" style="left:'+(g.pA*100)+'%;width:'+
         (Math.max(0,g.pNow-g.pA)*100)+'%"></span>'+
       '<span class="gg-slack" style="left:'+((g.pOth==null?0:g.pOth)*100)+'%;display:'+
         (g.parted?"block":"none")+'"></span>'+
       '</span>';
    if(showCap) h+='<span class="gg-cap">'+g.cap+'</span>';
    return h+'</span>';
  }
  // Repoint a gauge already on screen instead of rebuilding it. Rebuilding drops
  // the element, and with it the CSS transition -- so the bar would jump on every
  // keystroke rather than draining as the quantity is typed.
  function ggApply(node, o){
    if(!node) return;
    var g=ggCalc(o); if(!g) return;
    node.className = node.className.replace(GG_STATES,"").replace(/\s+/g," ").trim()+" "+g.state;
    node.setAttribute("title", g.title);
    var pct=node.querySelector(".gg-pct");
    if(pct) pct.textContent=g.right;
    var fill=node.querySelector(".gg-fill");
    if(fill){ fill.removeAttribute("data-w"); fill.style.width=(g.pA*100)+"%"; }
    var draw=node.querySelector(".gg-draw");
    if(draw){ draw.style.left=(g.pA*100)+"%"; draw.style.width=(Math.max(0,g.pNow-g.pA)*100)+"%"; }
    var tick=node.querySelector(".gg-slack");
    if(tick){ tick.style.left=((g.pOth==null?0:g.pOth)*100)+"%"; tick.style.display=g.parted?"block":"none"; }
    var cap=node.querySelector(".gg-cap");
    if(cap) cap.innerHTML=g.cap;
  }
  // run the fill animation for any gauges just written into `root`
  function ggPaint(root){
    if(!root) return;
    var bars=root.querySelectorAll(".gg-fill[data-w]");
    if(!bars.length) return;
    requestAnimationFrame(function(){
      bars.forEach(function(b){ b.style.width=b.getAttribute("data-w")+"%"; b.removeAttribute("data-w"); });
    });
  }
  // ---- shared list filter bar (search / farm / status / date range) ----
  function fbar(rows, opts){
    var farms={}; rows.forEach(function(r){ if(r.farm) farms[r.farm]=1; });
    var h='<div class="lfb">'+
      '<input type="text" data-f="q" placeholder="'+esc(opts.ph||"Search…")+'">'+
      '<select data-f="farm"><option value="">All '+esc(TX("top_plural","Farms")).toLowerCase()+'</option>'+Object.keys(farms).sort().map(function(f){ return '<option>'+esc(f)+'</option>'; }).join("")+'</select>';
    if(opts.statuses && opts.statuses.length){
      h+='<select data-f="st"><option value="">All statuses</option>'+opts.statuses.map(function(s){ return '<option>'+esc(s)+'</option>'; }).join("")+'</select>';
    }
    if(opts.dates){ h+='<label>From</label><input type="date" data-f="from"><label>To</label><input type="date" data-f="to">'; }
    h+='<button type="button" class="lfb-clear" data-f="clear">Clear</button><span class="lfb-count" data-f="count"></span></div><div class="lfb-body"></div>';
    return h;
  }
  function fwire(box, rows, get, draw){
    var q=box.querySelector('[data-f="q"]'), farm=box.querySelector('[data-f="farm"]'), st=box.querySelector('[data-f="st"]'),
        from=box.querySelector('[data-f="from"]'), to=box.querySelector('[data-f="to"]'),
        clr=box.querySelector('[data-f="clear"]'), cnt=box.querySelector('[data-f="count"]'),
        body=box.querySelector('.lfb-body');
    function apply(){
      var vq=((q&&q.value)||"").trim().toLowerCase(), vf=(farm&&farm.value)||"", vs=(st&&st.value)||"",
          vfrom=(from&&from.value)||"", vto=(to&&to.value)||"";
      var out=rows.filter(function(r){
        var g=get(r);
        if(vf && g.farm!==vf) return false;
        if(vs && g.status!==vs) return false;
        if(vfrom && g.date && g.date<vfrom) return false;
        if(vto && g.date && g.date>vto) return false;
        if(vq && g.hay.indexOf(vq)<0) return false;
        return true;
      });
      if(cnt) cnt.textContent=out.length+" of "+rows.length;
      draw(body, out);
    }
    [q,farm,st,from,to].forEach(function(e){ if(!e) return; if(e.tagName==="INPUT" && e.type==="text"){ e.oninput=apply; } else { e.onchange=apply; } });
    if(clr) clr.onclick=function(){ [q,farm,st,from,to].forEach(function(e){ if(e) e.value=""; }); apply(); };
    apply();
  }
  function isodate(v){ return v?String(v).slice(0,10):""; }

  // ── plan close (shared) ───────────────────────────────────────────
  // Close workflow lives in the wm_actuals script (single source of truth), so we
  // POST there directly with the plan name. The GM, or the plan's farm
  // manager, closes at once; anyone else asks that farm manager.
  function closeCall(action, plan, reason, rating){
    var token = (typeof frappe!=="undefined" && frappe.csrf_token) ? frappe.csrf_token : "";
    var p=new URLSearchParams();
    p.append("action", action); p.append("plan", plan); p.append("reason", reason);
    if(rating) p.append("rating", rating);
    return fetch("/api/method/wm_actuals", {
      method:"POST",
      headers:{ "Content-Type":"application/x-www-form-urlencoded", "X-Frappe-CSRF-Token":token, "Accept":"application/json" },
      body:p.toString(), credentials:"same-origin"
    }).then(readOr).then(function(j){ return j.message||{}; });
  }
  // who may close this plan at once is the server's call: the GM on any farm, a farm
  // manager on their own (2026-12-07); everyone else asks the plan's farm manager
  function openCloseDialog(plan, onDone){
    closeCall("act_close_roles", plan, "", "").then(function(d){
      buildCloseDialog(plan, onDone, !!d.can_close_now);
    }).catch(function(e){ toast("Could not check close permissions"); });
  }
  function buildCloseDialog(plan, onDone, isGm){
    // a request goes to the plan's farm manager, who rates the work -- no rating asked here
    var toFm = !isGm;
    var dlg=el("wp-closedialog");
    var title = isGm ? "Close plan now" : "Request close";
    var desc = isGm
      ? "Rate the work done. Open draft actuals are sent for approval (your close is the farm manager step on your own farm; HR and the GM still approve) and the plan is capped (target kept for reporting). A reason is required."
      : "This sends a close request to the farm manager, who rates the work and closes the plan. Entry stays open until then. A reason is required.";
    dlg.innerHTML =
      '<div style="background:#fff;max-width:440px;width:92%;border:2px solid var(--ink)">'+
        '<div style="display:flex;justify-content:space-between;align-items:center;padding:14px 18px;border-bottom:1px solid var(--faint)">'+
          '<div style="font-size:13px;font-weight:700">'+title+'</div>'+
          '<button type="button" id="wpc-x" style="border:none;background:none;font-size:20px;line-height:1;color:var(--mute);cursor:pointer">&times;</button>'+
        '</div>'+
        '<div style="padding:16px 18px">'+
          '<div style="font-size:12px;color:#444;margin-bottom:10px">'+esc(desc)+' <span style="color:#777">Plan <b>'+esc(plan)+'</b>.</span></div>'+
          '<label style="display:block;font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);font-weight:600;margin-bottom:5px">Reason (required)</label>'+
          '<textarea id="wpc-reason" rows="3" style="font-family:inherit;font-size:13px;border:1px solid var(--line);padding:8px 10px;width:100%;background:#fff;color:var(--ink);resize:vertical" placeholder="e.g. crop finished early, '+esc(TX("unit_singular","block").toLowerCase())+' cleared ahead of target"></textarea>'+
          (toFm?'':'<label style="display:block;font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);font-weight:600;margin:10px 0 5px">Rating of the work done (required)</label>')+
          (toFm?'':'<select id="wpc-rating" style="font-family:inherit;font-size:13px;border:1px solid var(--line);padding:7px 10px;background:#fff"><option value="">— rate it —</option><option>1 - Good</option><option>2 - Fair</option><option>3 - Rework</option></select>')+
        '</div>'+
        '<div style="display:flex;justify-content:flex-end;gap:10px;padding:14px 18px;border-top:1px solid var(--faint)">'+
          '<button type="button" class="btn" id="wpc-cancel">Cancel</button>'+
          '<button type="button" class="btn solid" id="wpc-go" disabled>'+(isGm?"Close now":"Send request")+'</button>'+
        '</div>'+
      '</div>';
    dlg.style.display="flex";
    var ta=el("wpc-reason"), go=el("wpc-go");
    ta.oninput=function(){ go.disabled=!ta.value.trim(); };
    function shut(){ dlg.style.display="none"; dlg.innerHTML=""; }
    el("wpc-x").onclick=shut; el("wpc-cancel").onclick=shut;
    dlg.onclick=function(ev){ if(ev.target===dlg) shut(); };
    go.onclick=function(){
      var reason=(ta.value||"").trim();
      if(!reason){ toast("A reason is required"); return; }
      var rating=toFm ? "" : el("wpc-rating").value;
      if(!rating && !toFm){ toast("Rate the work done first"); return; }
      go.disabled=true;
      closeCall(isGm?"act_close_confirm":"act_close_request", plan, reason, rating).then(function(d){
        if(d.error){ toast("Error: "+d.error); go.disabled=false; return; }
        shut();
        toast(isGm ? "Plan closed" : ("Close request sent to the "+(d.sent_to==="Farm Manager"?"farm manager":"GM")));
        if(typeof onDone==="function") onDone();
      }).catch(function(e){ toast("Close failed"); go.disabled=false; });
    };
  }

  // ── master plan: the budget the planner draws down against ──────────────
  var MP = { roles:null, inited:false };
  function loadMasterPlans(){
    if(!MP.inited){
      MP.inited=true;
      el("mp-refresh").onclick=loadMasterPlans;
      el("mp-farm").onchange=loadMasterPlans;
      var stages=el("mp-stages");
      if(stages) stages.querySelectorAll("[data-stage]").forEach(function(b){
        b.onclick=function(){
          stages.querySelectorAll("[data-stage]").forEach(function(x){ x.setAttribute("aria-selected","false"); });
          b.setAttribute("aria-selected","true");
          el("mp-state").value=b.getAttribute("data-stage");
          loadMasterPlans();
        };
      });
      el("mp-new").onclick=function(){ mpOpenForm(null, loadMasterPlans); };
    }
    var box=el("mp-body");
    box.innerHTML='<div class="empty">Loading…</div>';
    call({ action:"meta" }, "wm_masterplan").then(function(m){
      MP.roles=m;
      var fs=el("mp-farm");
      if(fs && !fs.options.length){
        var oAll=document.createElement("option"); oAll.value=""; oAll.textContent="All "+TX("top_plural","Farms").toLowerCase(); fs.appendChild(oAll);
        (m.farms||[]).forEach(function(f){
          var o=document.createElement("option"); o.value=f; o.textContent=f; fs.appendChild(o);
        });
      }
      // raising a plan belongs to the farm managers, the HR head and the GM; a
      // consultant reviews and may correct in place, so can_edit is the wrong flag
      if(el("mp-new")) el("mp-new").style.display = m.can_create ? "" : "none";
      var cnt={}; (m.counts||[]).forEach(function(c){ cnt[c.st]=c.n; });
      var badge={ "mpc-consultant":"Pending Consultant", "mpc-gm":"Pending GM",
                  "mpc-appr":"Approved", "mpc-draft":"Draft", "mpc-rej":"Rejected" };
      Object.keys(badge).forEach(function(id){
        var e=el(id); if(e) e.textContent=fmt(cnt[badge[id]]||0);
      });
      return call({ action:"list", farm:(el("mp-farm").value||""),
                    state:(el("mp-state").value||"") }, "wm_masterplan");
    }).then(function(d){
      var rows=d.plans||[];
      MP.canGm=d.can_gm_approve; MP.canDecide=d.can_decide; MP.rows=rows;
      if(!rows.length){
        var fv=el("mp-farm").value;
        box.innerHTML='<div class="empty">No master plans'+(fv?(" for "+esc(fv)):"")+' yet.</div>';
        return;
      }
      var stage=el("mp-state").value;
      var mpAct = (stage==="Pending Consultant" && MP.canDecide) ||
                  (stage==="Pending GM" && MP.canGm);
      var h='';
      var note={"Pending Consultant":"Waiting on the consultants. Approve sends the plan to the general manager.",
                "Pending GM":"Waiting on the general manager. Approve puts the planned value in force.",
                "Approved":"In force. These are the planned values the planner caps every request against.",
                "Draft":"Still with whoever raised them — not yet submitted for review.",
                "Rejected":"Turned down. The raiser can edit one and submit it again."}[stage];
      if(note) h+='<div class="mpd-stagenote">'+esc(note)+'</div>';
      if(mpAct){
        h+='<div class="mpd-bulk" id="mpl-bulkbar">'+
             '<label><input type="checkbox" id="mpl-all"> Select all</label>'+
             '<span class="hint" id="mpl-sel">none selected</span>'+
             '<span style="flex:1"></span>'+
             '<button type="button" class="btn sm solid" id="mpl-appr" disabled>Approve selected</button>'+
             '<button type="button" class="btn sm" id="mpl-rej" disabled style="color:#b91c1c;border-color:#fca5a5">Reject selected</button>'+
           '</div>';
      }
      h+='<div class="mpf-tablewrap"><table><thead><tr>'+
        (mpAct?'<th style="width:30px"></th>':'')+'<th>Master plan</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Period</th>'+
        '<th class="n">Activities</th><th class="n">Man days</th><th class="n">Budget KES</th>'+
        '<th>Status</th><th>Raised by</th></tr></thead><tbody>';
      rows.forEach(function(r){
        h+='<tr>'+
           (mpAct?('<td><input type="checkbox" class="mpl-ck" data-n="'+esc(r.name)+'" data-st="'+esc(r.workflow_state||"")+'"></td>'):'')+
           '<td class="m" style="font-size:10px"><a href="#" data-mp="'+esc(r.name)+'">'+esc(r.name)+'</a></td>'+
           '<td>'+esc(r.farm||"")+'</td>'+
           '<td class="m" style="font-size:10px">'+esc(r.period_from)+' → '+esc(r.period_to)+'</td>'+
           '<td class="n m">'+fmt(r.total_activities)+'</td>'+
           '<td class="n m">'+fmt(r.total_man_days)+'</td>'+
           '<td class="n m">'+fmt(r.total_cost,2)+'</td>'+
           '<td>'+mpStateTag(r.workflow_state)+'</td>'+
           '<td style="font-size:10px">'+esc((r.raised_by||"").split("@")[0])+'</td></tr>';
      });
      box.innerHTML=h+'</tbody></table></div>';
      if(mpAct) wirePlanBulk(box);
      box.querySelectorAll("[data-mp]").forEach(function(a){
        a.onclick=function(ev){ ev.preventDefault(); openMasterPlan(a.getAttribute("data-mp")); };
      });
    }).catch(function(e){ box.innerHTML='<div class="empty">Could not load: '+esc(e.message)+'</div>'; });
  }
  function wirePlanBulk(box){
    var picked=function(st){
      var out=[];
      box.querySelectorAll(".mpl-ck").forEach(function(c){
        if(c.checked && (!st || c.getAttribute("data-st")===st)) out.push(c.getAttribute("data-n"));
      });
      return out;
    };
    var sync=function(){
      var k=picked().length;
      el("mpl-sel").textContent = k? (k+" selected") : "none selected";
      if(el("mpl-appr")) el("mpl-appr").disabled = !k;
      if(el("mpl-rej"))  el("mpl-rej").disabled  = !k;
    };
    var paintRow=function(c){
      var tr=c.parentNode; while(tr && tr.tagName!=="TR") tr=tr.parentNode;
      if(tr) tr.className = c.checked ? "mpl-on" : "";
    };
    box.querySelectorAll(".mpl-ck").forEach(function(c){
      c.onchange=function(){ paintRow(c); sync(); };
    });
    if(el("mpl-all")) el("mpl-all").onchange=function(){
      var on=this.checked;
      box.querySelectorAll(".mpl-ck").forEach(function(c){ c.checked=on; paintRow(c); });
      sync();
    };
    // each plan is judged on its own state server-side, so a mixed selection
    // reports per plan instead of refusing the lot
    var run=function(op,names,btn){
      if(!names.length) return;
      btn.disabled=true;
      call({action:"plans_bulk", op:op, names:JSON.stringify(names)}, "wm_masterplan").then(function(d){
        if(d.error){ toast(d.error); btn.disabled=false; return; }
        var msg=(d.done||[]).length+" plan"+((d.done||[]).length===1?"":"s")+" "+
                (op==="approve"?"approved":op==="reject"?"rejected":"sent to the GM");
        if((d.failed||[]).length){
          msg+=" \u00b7 "+d.failed.length+" skipped: "+d.failed.map(function(f){ return f.name+" ("+f.why+")"; }).join(", ");
        }
        toast(msg);
        loadMasterPlans();
      }).catch(function(){ toast("Could not apply that"); btn.disabled=false; });
    };
    // "approve" means whatever approval this stage is: the consultants pass the
    // plan to the GM, the GM puts it in force
    var stage=el("mp-state").value;
    var op = (stage==="Pending Consultant") ? "send_to_gm" : "approve";
    if(el("mpl-appr")) el("mpl-appr").onclick=function(){ run(op,picked(),this); };
    if(el("mpl-rej"))  el("mpl-rej").onclick=function(){ run("reject",picked(),this); };
  }

  function openMasterPlan(name){
    var box=el("mp-body");
    box.innerHTML='<div class="empty">Loading…</div>';
    call({ action:"get", name:name }, "wm_masterplan").then(function(d){
      if(d.error){ toast(d.error); return; }
      var p=d.plan, acts=d.activities||[];
      // "get" reads the last-persisted planned/remaining figures, which only "headroom"
      // refreshes -- pull it for this plan's own period so "Left" is never stale.
      // NAME THE PLAN. This asks about `name`'s own period, and headroom used to
      // take whichever approved plan started latest -- fine while a farm held
      // one, and once it can hold two over the same days that silently answered
      // about the wrong budget. headroom now says `ambiguous` rather than
      // guessing, so not naming it here returned no activities at all and every
      // Progress and Left cell read zero.
      return call({ action:"headroom", farm:p.farm, from_date:p.period_from,
                    to_date:p.period_to, master_plan:name },
                  "wm_masterplan").then(function(hd){
        var byRow={};
        (hd.activities||[]).forEach(function(x){ byRow[x.row]=x; });
        acts.forEach(function(a){
          var live=byRow[a.name];
          // done_* are computed, never stored on the line, so "get" cannot return
          // them -- omitting them here left every Progress cell reading zero, which
          // renders as "not started" however much work had actually been confirmed
          if(live){ a.planned_qty=live.planned_qty; a.planned_cost=live.planned_cost;
                    a.remaining_qty=live.remaining_qty; a.remaining_cost=live.remaining_cost;
                    a.done_qty=live.done_qty; a.done_cost=live.done_cost; }
        });
        return {p:p, acts:acts, rate_drift:d.rate_drift, spanning:hd.spanning||[],
                can_edit:d.can_edit, can_decide:d.can_decide, can_gm_approve:d.can_gm_approve,
                edit_is_review:d.edit_is_review, deciding_as_standin:d.deciding_as_standin,
                can_send_to_gm:d.can_send_to_gm, undecided_lines:d.undecided_lines,
                edited_lines:d.edited_lines, ok_lines:d.ok_lines,
                leader_options:d.leader_options||[], stand_ins:d.stand_ins||[],
                can_set_leaders:d.can_set_leaders, missing_leaders:d.missing_leaders||0,
                portions:d.portions||[], split:d.split||{}, portion_changes:d.portion_changes||[],
                can_set_portions:d.can_set_portions};
      }).catch(function(){ return {p:p, acts:acts, rate_drift:d.rate_drift, spanning:[],
                can_edit:d.can_edit, can_decide:d.can_decide, can_gm_approve:d.can_gm_approve,
                edit_is_review:d.edit_is_review, deciding_as_standin:d.deciding_as_standin,
                can_send_to_gm:d.can_send_to_gm, undecided_lines:d.undecided_lines,
                edited_lines:d.edited_lines, ok_lines:d.ok_lines,
                leader_options:d.leader_options||[], stand_ins:d.stand_ins||[],
                can_set_leaders:d.can_set_leaders, missing_leaders:d.missing_leaders||0,
                portions:d.portions||[], split:d.split||{}, portion_changes:d.portion_changes||[],
                can_set_portions:d.can_set_portions}; });
    }).then(function(res){
      if(!res) return;
      var p=res.p, acts=res.acts;
      var mpTotQty=0, mpTotCost=0, mpTotMd=0, mpTotLeft=0, mpTotPlan=0, mpTotDone=0;
      acts.forEach(function(a){
        mpTotQty+=(a.work_qty||0); mpTotCost+=(a.cost||0); mpTotMd+=(a.man_days||0);
        mpTotLeft+=(a.remaining_cost!=null?a.remaining_cost:0);
        mpTotPlan+=(a.planned_cost||0); mpTotDone+=(a.done_cost||0);
      });
      var h='<button type="button" class="mpd-back" id="mp-back">&larr; All master plans</button>'+
        '<div class="mpd-head"><div class="mpd-top">'+
          '<div><div class="mpd-name">'+esc(p.name)+' &middot; '+esc(p.farm)+'</div>'+
            '<div class="mpd-meta">'+esc(p.period_from)+' &rarr; '+esc(p.period_to)+
            (p.raised_by?(' &middot; raised by '+esc((p.raised_by||"").split("@")[0])):'')+
            (p.gm_approved_by?(' &middot; approved by '+esc((p.gm_approved_by||"").split("@")[0])):'')+
            '</div></div>'+
          mpStateTag(p.workflow_state)+
        '</div>'+
        '<div class="mpd-figs">'+
          '<div><span class="fk">Activities</span><span class="fv">'+fmt(acts.length)+'</span></div>'+
          '<div><span class="fk">Man days</span><span class="fv">'+fmt(mpTotMd)+'</span></div>'+
          '<div><span class="fk">Planned value</span><span class="fv">KES '+fmt(mpTotCost,2)+'</span></div>'+
          '<div><span class="fk">Still available</span><span class="fv">KES '+fmt(mpTotLeft,2)+'</span></div>'+
          '<div><span class="fk">Delivered</span><span class="fv">KES '+fmt(mpTotDone,2)+'</span></div>'+
        '</div>'+
        // the whole plan's money as one delivery bar: budgeted, committed, done.
        // Quantities are not added up here -- trees, hours and kilos share no total.
        '<div style="margin-top:13px">'+
          gauge({size:"md", mode:"delivery", label:"Planned value on this plan",
                 cost_total:mpTotCost, cost_planned:mpTotPlan, cost_done:mpTotDone}) +
        '</div></div>';
      // hiding these is only a convenience -- every rule they call is re-checked
      // and re-reported by the server, never trusted from these flags alone
      if(res.can_edit || res.can_decide || res.can_gm_approve){
        h+='<div class="btns" style="margin:8px 0 4px">';
        if(res.can_edit){
          // during review the same button corrects the plan in place; submitting is
          // the raiser's action alone, and the server refuses it in any other state
          h+='<button type="button" class="btn'+(res.edit_after_approval?' solid':'')+'" id="mp-edit">'+
             (res.edit_after_approval?"Edit approved plan":
              res.edit_is_review?"Correct this plan":"Edit")+'</button>';
          if(res.edit_after_approval){
            // this plan is in force and the planner is capping against it, so say
            // so before he opens it rather than after he has changed a number
            h+='<span class="hint">In force — the planner is already spending against '+
               'these lines. Figures can be raised, but not cut below what is planned.</span>';
          }
          if(!res.edit_is_review){
            h+='<button type="button" class="btn solid" id="mp-submitrev">Submit for review</button>';
          }
        }
        if(res.can_decide){
          // the plan also advances on its own once the last line is decided; this is
          // the explicit step, and it says what is still outstanding rather than
          // simply not being there
          if(res.can_send_to_gm){
            h+='<button type="button" class="btn solid" id="mp-sendgm">Approve &amp; send to GM</button>';
          } else {
            var why = res.edited_lines ? (res.edited_lines+" line"+(res.edited_lines>1?"s":"")+" marked Edit work — goes back to the raiser")
                    : res.undecided_lines ? (res.undecided_lines+" line"+(res.undecided_lines>1?"s":"")+" still undecided")
                    : !res.ok_lines ? "every line rejected — nothing to approve"
                    : "";
            h+='<button type="button" class="btn" id="mp-sendgm" disabled title="'+esc(why)+'">Send to GM</button>'+
               (why?'<span class="hint">'+esc(why)+'</span>':'');
          }
          h+='<button type="button" class="btn" id="mp-rejectdoc" style="color:#b91c1c;border-color:#fca5a5">Reject entire plan</button>';
        }
        if(res.can_gm_approve){
          h+='<button type="button" class="btn solid" id="mp-gmapprove">GM Approve</button>'+
             '<button type="button" class="btn" id="mp-rejectdoc" style="color:#b91c1c;border-color:#fca5a5">Reject</button>';
        }
        h+='</div>';
      }
      if(res.deciding_as_standin){
        h+='<div class="mpd-standin">You are deciding these lines as the <b>general manager standing in '+
           'for a consultant</b>. Each decision is recorded against your name on the line and on this plan.</div>';
      }
      if((res.rate_drift||[]).length){
        var anyUnit=res.rate_drift.some(function(x){ return x.kind==="unit"; });
        h+='<div class="mpd-drift">'+
           '<b>This plan was priced at rates that have since changed.</b> '+
           (anyUnit ? 'Some of it changed unit, which the plan cannot convert on its own:'
                    : 'The money is fixed, so fewer units now fit the same budget:')+
           '<ul style="margin:6px 0 0 16px">';
        res.rate_drift.forEach(function(x){
          if(x.kind==="unit"){
            h+='<li><b>'+esc(taskName(x.task))+' changed unit.</b> Priced per '+esc(x.budget_uom||"—")+
               ' at '+fmt(x.budget_rate,6)+'; the task is now priced per '+esc(x.live_uom||"—")+
               ' at '+fmt(x.live_rate,6)+'. The quantity has to be re-entered in the new unit — '+
               'one '+esc(x.budget_uom||"unit")+' is not one '+esc(x.live_uom||"unit")+'.</li>';
          } else {
            h+='<li>'+esc(taskName(x.task))+' — planned at '+fmt(x.budget_rate,6)+', now '+fmt(x.live_rate,6)+
               ' (same work would cost '+fmt(x.cost_at_live_rate,2)+')</li>';
          }
        });
        h+='</ul></div>';
      }
      // requests that cross this period's edge are not counted against it -- say so
      // here rather than let the figures quietly disagree with the planner's list
      if((res.spanning||[]).length){
        h+='<div class="mpp-span"><b>'+fmt(res.spanning.length)+' request'+
           (res.spanning.length===1?'':'s')+' overlap'+(res.spanning.length===1?'s':'')+
           ' these dates without sitting inside them, so '+(res.spanning.length===1?'it is':'they are')+
           ' not counted against this plan.</b> A request belongs to the plan it fits wholly '+
           'within — the rule the planner applies when one is raised. '+
           'Older requests can straddle two periods:<ul style="margin:6px 0 0 16px">';
        res.spanning.forEach(function(x){
          h+='<li>'+esc(x.name)+' — '+esc(taskName(x.task))+', '+fmt(x.quantity)+' over '+
             esc(x.from_date)+' → '+esc(x.to_date)+' ('+esc(x.workflow_state||'')+')</li>';
        });
        h+='</ul></div>';
      }
      h+='<div class="note" style="margin-bottom:8px">Click an activity to trace it the whole way down — requested, crewed, recorded, confirmed and paid — including stale drafts still holding the line.</div>';
      var mpColspan = 12;
      // TEAM LEADERS. Who runs each activity; changed here at any stage of the
      // plan through set_leaders, which never touches the budget.
      var tlOpts = res.leader_options||[];
      var tlName = {};
      tlOpts.forEach(function(o){ tlName[o.user]=o.full_name||o.user; });
      function tlLabel(u){ return u ? (tlName[u]||String(u).split("@")[0]) : ""; }
      function tlSelect(cls, attrs, cur, blank){
        var s='<select class="'+cls+'" '+attrs+'><option value="">'+esc(blank||"— none —")+'</option>';
        var seen=false;
        tlOpts.forEach(function(o){
          if(o.user===cur) seen=true;
          s+='<option value="'+esc(o.user)+'"'+(o.user===cur?' selected':'')+'>'+esc(o.full_name||o.user)+
             (o.on_farm?'':' (not on the list)')+'</option>';
        });
        if(cur && !seen) s+='<option value="'+esc(cur)+'" selected>'+esc(cur)+'</option>';
        return s+'</select>';
      }
      if(res.missing_leaders){
        h+='<div class="mpf-clash" style="margin:0 0 10px"><b>'+fmt(res.missing_leaders)+' activit'+
           (res.missing_leaders===1?'y has':'ies have')+' no team leader.</b> Every activity needs one. '+
           (res.can_set_leaders ? 'Pick them in the Team leader column and press <b>Save team leaders</b>.'
                                : 'Ask the farm manager or the GM to name them.')+'</div>';
      }
      h+='<div class="mpf-tablewrap"><table><thead><tr><th>Activity</th><th>Team leader</th><th class="n">Man days</th><th class="n">Days</th>'+
         '<th class="n">Work</th><th>Unit</th><th class="n">Rate</th><th class="n">Cost</th>'+
         '<th class="n">Planned</th><th class="n">Left</th><th>Progress</th><th>Remarks</th></tr></thead><tbody>';
      acts.forEach(function(a,i){
        var exhausted = (a.remaining_qty!=null && a.remaining_qty<=0.005) ||
                        (a.remaining_cost!=null && a.remaining_cost<=0.005);
        var nParts=(res.portions||[]).filter(function(x){ return x.task===a.task; }).length;
        h+='<tr class="mp-actrow" data-ai="'+i+'" style="cursor:pointer"><td>'+esc(taskName(a.task))+
           (nParts?' <span class="mpd-used" title="split between team leaders" style="background:#e0e7ff;color:#3730a3">split ×'+nParts+'</span>':'')+
           (((res.split||{})[a.task]||{}).over?' <span class="mpd-used" style="background:#fee2e2;color:#991b1b">portions over</span>':'')+'</td>'+
           '<td>'+(res.can_set_leaders ? tlSelect("mp-tl"+(a.team_leader?"":" mpf-need"), 'data-ti="'+i+'"', a.team_leader, "— pick —")
                                       : (a.team_leader ? esc(tlLabel(a.team_leader)) : '<span class="mp-notl">No team leader</span>'))+'</td>'+
           '<td class="n m">'+fmt(a.man_days)+'</td>'+
           '<td class="n m">'+fmt(a.days)+'</td><td class="n m">'+fmt(a.work_qty)+'</td>'+
           '<td>'+esc(a.uom||"")+'</td><td class="n m">'+fmt(a.rate,6)+'</td>'+
           '<td class="n m">'+fmt(a.cost,2)+'</td><td class="n m">'+fmt(a.planned_qty)+'</td>'+
           '<td class="n m" style="white-space:nowrap">'+fmt(a.remaining_qty)+
           (exhausted?' <span class="mpd-used">fully planned</span>':'')+'</td>'+
           // the bar answers "how is this going", not "can more be planned" -- the
           // Planned and Left columns beside it already answer that one
           '<td style="min-width:168px">'+
           // "not started" is a claim about the work, so it is only made when the
           // live figures actually arrived. Without them the cell says it has
           // nothing to report rather than reporting nothing as zero.
           (a.done_qty==null
             ? '<span class="gg-alt" style="font-size:10.5px">progress unavailable</span>'
             : gauge({size:"sm", cap:true, mode:"delivery", uom:a.uom,
                      qty_total:a.work_qty, qty_planned:a.planned_qty, qty_done:a.done_qty}))+'</td>'+
           '<td style="font-size:10px">'+esc(a.remarks||"")+
           (a.original_qty?('<span class="mpd-was">was '+fmt(a.original_qty)+'</span>'):'')+'</td>'+
'</tr>';
        h+='<tr class="mp-actdetail" data-ad="'+i+'" style="display:none"><td colspan="'+mpColspan+'" style="background:var(--wash);padding:0">'+
           '<div class="mp-consumers" data-panel="'+i+'"></div></td></tr>';
      });
      h+='</tbody></table></div>';
      // ACTIVITY PORTIONS live in their own panel, painted by ptPaint below
      h+='<div id="mp-pt" style="margin-top:14px"></div>';
      // STAND-INS: while a team leader is away their activities on this plan pass
      // to someone else for those dates, and that work counts to the stand-in
      var sis = (res.stand_ins||[]).slice();
      h+='<div class="mp-tlpanel" style="margin-top:14px"><div class="sech" style="font-weight:600;margin-bottom:6px">Team leader stand-ins</div>'+
         '<div class="note" style="margin-bottom:6px">While a team leader is away, the stand-in runs their activities on this plan '+
         'between the dates, and that work counts toward the stand-in’s KPIs.</div>'+
         '<div class="mpf-tablewrap"><table><thead><tr><th>Team leader</th><th>Stand-in</th><th>From</th><th>To</th><th>Note</th>'+
         (res.can_set_leaders?'<th></th>':'')+'</tr></thead><tbody id="mp-si-body"></tbody></table></div>';
      if(res.can_set_leaders){
        h+='<div class="btns" style="margin-top:8px"><button type="button" class="btn sm" id="mp-si-add">+ Add stand-in</button>'+
           '<button type="button" class="btn sm solid" id="mp-tl-save">Save team leaders</button></div>';
      }
      h+='</div>';
      box.innerHTML=h;
      ggPaint(box);
      function siRender(){
        var b=el("mp-si-body"); if(!b) return;
        if(!sis.length){ b.innerHTML='<tr><td colspan="6" class="hint">No stand-ins.</td></tr>'; return; }
        var r='';
        sis.forEach(function(s,k){
          if(res.can_set_leaders){
            r+='<tr data-si="'+k+'"><td>'+tlSelect("mp-si-tl", 'data-k="'+k+'"', s.team_leader, "— pick —")+'</td>'+
               '<td>'+tlSelect("mp-si-si", 'data-k="'+k+'"', s.stand_in, "— pick —")+'</td>'+
               '<td><input type="date" class="mp-si-fd" data-k="'+k+'" value="'+esc(s.from_date||"")+'"></td>'+
               '<td><input type="date" class="mp-si-td" data-k="'+k+'" value="'+esc(s.to_date||"")+'"></td>'+
               '<td><input type="text" class="mp-si-nt" data-k="'+k+'" value="'+esc(s.note||"")+'" placeholder="e.g. annual leave"></td>'+
               '<td><button type="button" class="btn sm mp-si-del" data-k="'+k+'">Remove</button></td></tr>';
          } else {
            r+='<tr><td>'+esc(tlLabel(s.team_leader))+'</td><td>'+esc(tlLabel(s.stand_in))+'</td><td class="m">'+esc(s.from_date)+
               '</td><td class="m">'+esc(s.to_date)+'</td><td>'+esc(s.note||"")+'</td></tr>';
          }
        });
        b.innerHTML=r;
        b.querySelectorAll("select,input").forEach(function(x){
          x.onchange=function(){
            var k=parseInt(x.getAttribute("data-k"),10), c=x.className;
            var f = c==="mp-si-tl"?"team_leader": c==="mp-si-si"?"stand_in": c==="mp-si-fd"?"from_date": c==="mp-si-td"?"to_date":"note";
            sis[k][f]=x.value;
          };
        });
        b.querySelectorAll(".mp-si-del").forEach(function(x){
          x.onclick=function(){ sis.splice(parseInt(x.getAttribute("data-k"),10),1); siRender(); };
        });
      }
      siRender();
      var siAdd=el("mp-si-add");
      if(siAdd) siAdd.onclick=function(){ sis.push({team_leader:"",stand_in:"",from_date:"",to_date:"",note:""}); siRender(); };
      var tlSave=el("mp-tl-save");
      if(tlSave) tlSave.onclick=function(){
        var leaders={};
        box.querySelectorAll("select.mp-tl").forEach(function(x){ leaders[acts[parseInt(x.getAttribute("data-ti"),10)].task]=x.value||""; });
        tlSave.disabled=true;
        call({action:"set_leaders", name:p.name, leaders:JSON.stringify(leaders),
              stand_ins:JSON.stringify(sis)}, "wm_masterplan").then(function(d2){
          if(d2.error){ toast(d2.error); tlSave.disabled=false; return; }
          toast("Team leaders saved"+(d2.restamped?(" — "+d2.restamped+" weekly plan"+(d2.restamped===1?"":"s")+" moved"):""));
          openMasterPlan(p.name);
        }).catch(function(e){ toast("Could not save: "+e.message); tlSave.disabled=false; });
      };
      // ACTIVITY PORTIONS (2026-11-21). An activity keeps its own team leader,
      // accountable for the whole; under it the Farm Manager may split it between
      // team leaders -- their blocks and their share of the work and money. The
      // shares never add up past the activity, a block belongs to one share, and
      // weekly requests are capped by the share they are raised against.
      var ptBlocks=null;
      var ptSplit=res.split||{};
      function ptBlockLabel(b){
        if(ptBlocks){ for(var i=0;i<ptBlocks.length;i++){ if(ptBlocks[i].name===b) return ptBlocks[i].label; } }
        return lbl(b);
      }
      function ptPaint(editTask){
        var pb=el("mp-pt"); if(!pb) return;
        var parts=res.portions||[];
        var ph='<div class="sech" style="font-weight:600;margin-bottom:6px">Activity portions</div>'+
          '<div class="note" style="margin-bottom:6px">Split an activity between team leaders: each gets their own '+
          esc(TX("unit_plural","blocks")).toLowerCase()+' and a share of the work and money. The activity’s team leader stays accountable '+
          'for the whole. Weekly requests are raised against one share and cannot go past it.</div>';
        var splitActs=acts.filter(function(a){ return parts.some(function(x){ return x.task===a.task; }); });
        if(!splitActs.length && !editTask) ph+='<div class="hint" style="margin-bottom:6px">No activity is split.</div>';
        splitActs.forEach(function(a){
          if(a.task===editTask) return;
          var sp=ptSplit[a.task]||{}, atk=a.task;   // the id goes in attributes only
          ph+='<div class="mpf-tablewrap" style="margin-bottom:10px"><table><thead><tr><th colspan="7">'+esc(taskName(a.task))+
            ' <span style="font-weight:400;color:var(--mute)">· accountable: '+esc(tlLabel(a.team_leader)||"—")+
            ' · '+fmt(a.work_qty)+' '+esc(a.uom||"")+' / KES '+fmt(a.cost,2)+'</span>'+
            (res.can_set_portions?' <button type="button" class="btn sm" data-pted="'+esc(atk)+'" style="float:right">Edit portions</button>':'')+
            '</th></tr><tr><th>Team leader</th><th>'+esc(TX("unit_plural","Blocks"))+'</th><th class="n">Work</th><th class="n">Cost</th>'+
            '<th class="n">Man days</th><th class="n">Requested</th><th class="n">Left</th></tr></thead><tbody>';
          parts.filter(function(x){ return x.task===a.task; }).forEach(function(x){
            ph+='<tr><td><b>'+esc(tlLabel(x.team_leader))+'</b>'+(x.label?'<div style="font-size:10px;color:var(--mute)">'+esc(x.label)+'</div>':'')+'</td>'+
              '<td style="font-size:11px">'+(x.blocks||[]).map(ptBlockLabel).map(esc).join(", ")+'</td>'+
              '<td class="n m">'+fmt(x.work_qty)+'</td><td class="n m">'+fmt(x.cost,2)+'</td><td class="n m">'+fmt(x.man_days,1)+'</td>'+
              '<td class="n m">'+fmt(x.planned_qty)+'</td><td class="n m">'+fmt(x.remaining_qty)+
              (x.remaining_qty<=0.005?' <span class="mpd-used">used up</span>':'')+'</td></tr>';
          });
          ph+='<tr style="color:var(--mute)"><td colspan="2">'+(sp.legacy_qty>0.005?'Requests raised before the split: '+fmt(sp.legacy_qty)+' · ':'')+'Unallocated</td>'+
            '<td class="n m">'+fmt(sp.unallocated_qty)+'</td><td class="n m">'+fmt(sp.unallocated_cost,2)+'</td><td colspan="3"></td></tr>';
          if(sp.over) ph+='<tr><td colspan="7" style="color:#991b1b"><b>The portions add up to more than the activity.</b> Re-split them before this plan can move on.</td></tr>';
          ph+='</tbody></table></div>';
        });
        if(editTask){
          ph+='<div id="mp-pt-ed"></div>';
        } else if(res.can_set_portions){
          var unsplit=acts.filter(function(a){ return a.consultant_state!=="Rejected" && !parts.some(function(x){ return x.task===a.task; }); });
          if(unsplit.length){
            ph+='<div class="btns" style="margin:4px 0 8px"><select id="mp-pt-new"><option value="">— split an activity —</option>'+
              unsplit.map(function(a){ var atk=a.task; return '<option value="'+esc(atk)+'">'+esc(taskName(atk))+'</option>'; }).join("")+
              '</select><button type="button" class="btn sm" id="mp-pt-go">Split</button></div>';
          }
        }
        if((res.portion_changes||[]).length){
          ph+='<details style="margin-top:6px"><summary style="cursor:pointer;font-size:12px">Changes since approval ('+res.portion_changes.length+')</summary>'+
            '<div class="mpf-tablewrap"><table><thead><tr><th>When</th><th>Who</th><th>Activity</th><th>Change</th><th>Was</th><th>Now</th><th>Note</th></tr></thead><tbody>'+
            res.portion_changes.map(function(c){
              return '<tr><td class="m">'+esc(String(c.changed_on||"").slice(0,16))+'</td><td>'+esc(shortUser(c.changed_by))+'</td><td>'+esc(taskName(c.task))+
                '</td><td>'+esc(c.kind)+'</td><td>'+esc(c.kind==="leader"?tlLabel(c.old_value):c.old_value)+'</td><td>'+
                esc(c.kind==="leader"?tlLabel(c.new_value):c.new_value)+'</td><td>'+esc(c.note||"")+'</td></tr>';
            }).join("")+'</tbody></table></div></details>';
        }
        pb.innerHTML=ph;
        pb.querySelectorAll("[data-pted]").forEach(function(b){ b.onclick=function(){ ptEdit(b.getAttribute("data-pted")); }; });
        var go=el("mp-pt-go");
        if(go) go.onclick=function(){ var t=el("mp-pt-new").value; if(t) ptEdit(t); else toast("Pick the activity to split"); };
        if(editTask) ptEditor(editTask);
      }
      function ptEdit(task){
        if(ptBlocks){ ptPaint(task); return; }
        call({action:"blocks", farm:p.farm}).then(function(bd){ ptBlocks=bd.blocks||[]; ptPaint(task); })
          .catch(function(){ toast("Could not load the "+TX("unit_plural","blocks").toLowerCase()); });
      }
      function ptEditor(task){
        var ed=el("mp-pt-ed"); if(!ed) return;
        var a=null; acts.forEach(function(x){ if(x.task===task) a=x; });
        if(!a) return;
        var sp=ptSplit[task]||{};
        var rows=(res.portions||[]).filter(function(x){ return x.task===task; }).map(function(x){
          return {portion_key:x.portion_key, team_leader:x.team_leader, label:x.label||"", work_qty:x.work_qty,
                  days:x.days, blocks:(x.blocks||[]).slice(), planned_qty:x.planned_qty||0};
        });
        if(!rows.length) rows=[{team_leader:a.team_leader||"", label:"", work_qty:0, days:a.days, blocks:[], planned_qty:0},
                              {team_leader:"", label:"", work_qty:0, days:a.days, blocks:[], planned_qty:0}];
        function draw(){
          var tq=0; rows.forEach(function(r){ tq+=(parseFloat(r.work_qty)||0); });
          var legacy=sp.legacy_qty||0, left=(a.work_qty||0)-tq-legacy;
          var taken={}; rows.forEach(function(r,k){ r.blocks.forEach(function(b){ taken[b]=k; }); });
          var eh='<div class="mpf-tablewrap" style="border:2px solid #6366f1"><table><thead><tr><th colspan="6">Split '+esc(taskName(task))+
            ' <span style="font-weight:400;color:var(--mute)">· '+fmt(a.work_qty)+' '+esc(a.uom||"")+' at KES '+fmtRate(a.rate)+' · accountable: '+esc(tlLabel(a.team_leader)||"—")+'</span></th></tr>'+
            '<tr><th>Team leader</th><th>Label</th><th class="n">Work ('+esc(a.uom||"")+')</th><th class="n">Cost</th><th>'+esc(TX("unit_plural","Blocks"))+'</th><th></th></tr></thead><tbody>';
          rows.forEach(function(r,k){
            eh+='<tr><td>'+tlSelect("pt-tl"+(r.team_leader?"":" mpf-need"), 'data-k="'+k+'"', r.team_leader, "— pick —")+'</td>'+
              '<td><input type="text" class="pt-lb" data-k="'+k+'" value="'+esc(r.label)+'" placeholder="e.g. north crew" style="width:110px"></td>'+
              '<td class="n"><input type="number" min="0" step="any" class="pt-q" data-k="'+k+'" value="'+esc(r.work_qty)+'" style="width:90px;text-align:right">'+
              (r.planned_qty>0.005?'<div style="font-size:10px;color:var(--mute)">'+fmt(r.planned_qty)+' already requested</div>':'')+'</td>'+
              '<td class="n m">'+fmt((parseFloat(r.work_qty)||0)*(a.rate||0),2)+'</td>'+
              '<td style="max-width:340px"><div style="display:flex;flex-wrap:wrap;gap:4px">'+
              (ptBlocks||[]).map(function(b){
                var mine=r.blocks.indexOf(b.name)>=0, other=(taken[b.name]!=null && taken[b.name]!==k);
                return '<span data-k="'+k+'" data-b="'+esc(b.name)+'" style="cursor:'+(other?'not-allowed;opacity:.35':'pointer')+
                  ';font-size:10.5px;padding:2px 6px;border:1px solid var(--line);border-radius:4px'+(mine?';background:#c7d2fe;border-color:#6366f1':'')+'"'+
                  (other?' title="in another portion"':'')+'>'+esc(b.label)+'</span>';
              }).join("")+'</div></td>'+
              '<td><button type="button" class="btn sm pt-del" data-k="'+k+'">Remove</button></td></tr>';
          });
          eh+='<tr><td colspan="2" style="text-align:right">'+(legacy>0.005?'Requests raised before the split: '+fmt(legacy)+' · ':'')+'<b>Unallocated</b></td>'+
            '<td class="n m" style="'+(left<-0.005?'color:#991b1b;font-weight:700':'')+'">'+fmt(left)+'</td><td class="n m">'+fmt(left*(a.rate||0),2)+'</td>'+
            '<td colspan="2">'+(left<-0.005?'<span style="color:#991b1b">over the activity by '+fmt(-left)+'</span>':'')+'</td></tr>';
          eh+='</tbody></table></div><div class="btns" style="margin-top:6px">'+
            '<button type="button" class="btn sm" id="pt-add">+ Add portion</button>'+
            (p.workflow_state==="Approved"?'<input type="text" id="pt-note" placeholder="Why (kept in the change log)" style="flex:1;min-width:180px">':'')+
            '<button type="button" class="btn sm" id="pt-cancel">Cancel</button>'+
            '<button type="button" class="btn sm solid" id="pt-save">Save portions</button></div>';
          var keepNote=(el("pt-note")||{}).value||"";
          ed.innerHTML=eh;
          if(el("pt-note")) el("pt-note").value=keepNote;
          ed.querySelectorAll("select.pt-tl").forEach(function(x){ x.onchange=function(){ rows[+x.getAttribute("data-k")].team_leader=x.value; }; });
          ed.querySelectorAll(".pt-lb").forEach(function(x){ x.oninput=function(){ rows[+x.getAttribute("data-k")].label=x.value; }; });
          ed.querySelectorAll(".pt-q").forEach(function(x){ x.onchange=function(){ rows[+x.getAttribute("data-k")].work_qty=parseFloat(x.value)||0; draw(); }; });
          ed.querySelectorAll("[data-b]").forEach(function(x){
            x.onclick=function(){
              var k=+x.getAttribute("data-k"), b=x.getAttribute("data-b"), r=rows[k];
              if(taken[b]!=null && taken[b]!==k){ toast("That "+TX("unit_singular","block").toLowerCase()+" is in another portion"); return; }
              var at=r.blocks.indexOf(b); if(at>=0) r.blocks.splice(at,1); else r.blocks.push(b);
              draw();
            };
          });
          ed.querySelectorAll(".pt-del").forEach(function(x){ x.onclick=function(){ rows.splice(+x.getAttribute("data-k"),1); draw(); }; });
          el("pt-add").onclick=function(){ rows.push({team_leader:"", label:"", work_qty:0, days:a.days, blocks:[], planned_qty:0}); draw(); };
          el("pt-cancel").onclick=function(){ ptPaint(null); };
          el("pt-save").onclick=function(){
            var btn=el("pt-save"); btn.disabled=true;
            call({action:"set_portions", name:p.name, task:task, note:(el("pt-note")||{}).value||"",
                  portions:JSON.stringify(rows.map(function(r){ return {portion_key:r.portion_key||"", team_leader:r.team_leader,
                    label:r.label, work_qty:parseFloat(r.work_qty)||0, days:r.days||0, blocks:r.blocks}; }))}, "wm_masterplan").then(function(d2){
              if(d2.error){ toast(d2.error); btn.disabled=false; return; }
              toast(rows.length?"Portions saved":"Activity no longer split"); openMasterPlan(p.name);
            }).catch(function(e){ toast("Could not save: "+(e&&e.message||e)); btn.disabled=false; });
          };
        }
        draw();
      }
      ptPaint(null);
      if((res.portions||[]).length) call({action:"blocks", farm:p.farm}).then(function(bd){ ptBlocks=bd.blocks||[]; ptPaint(null); }).catch(function(){});
      var mpBack=el("mp-back");
      if(mpBack) mpBack.onclick=loadMasterPlans;
      var mpSendGm=el("mp-sendgm");
      if(mpSendGm && !mpSendGm.disabled) mpSendGm.onclick=function(){
        mpSendGm.disabled=true;
        call({action:"send_to_gm", name:p.name}, "wm_masterplan").then(function(d){
          if(d.error){ toast(d.error); mpSendGm.disabled=false; return; }
          toast(p.name+" sent to the GM");
          openMasterPlan(p.name);
        }).catch(function(){ toast("Could not send to the GM"); mpSendGm.disabled=false; });
      };
      var mpEditBtn=el("mp-edit");
      if(mpEditBtn) mpEditBtn.onclick=function(){ mpOpenForm(p.name, function(nm){ openMasterPlan(nm); }); };
      var mpSubBtn=el("mp-submitrev");
      if(mpSubBtn) mpSubBtn.onclick=function(){
        mpSubBtn.disabled=true;
        call({action:"submit_for_review", name:p.name}, "wm_masterplan").then(function(d2){
          if(d2.error){ toast(d2.error); mpSubBtn.disabled=false; return; }
          toast(p.name+" submitted for review");
          openMasterPlan(p.name);
        }).catch(function(){ toast("Could not submit"); mpSubBtn.disabled=false; });
      };
      var mpRejBtn=el("mp-rejectdoc");
      if(mpRejBtn) mpRejBtn.onclick=function(){
        mpRejBtn.disabled=true;
        call({action:"reject", name:p.name}, "wm_masterplan").then(function(d2){
          if(d2.error){ toast(d2.error); mpRejBtn.disabled=false; return; }
          toast(p.name+" rejected");
          openMasterPlan(p.name);
        }).catch(function(){ toast("Could not reject"); mpRejBtn.disabled=false; });
      };
      var mpGmBtn=el("mp-gmapprove");
      if(mpGmBtn) mpGmBtn.onclick=function(){
        mpGmBtn.disabled=true;
        call({action:"gm_approve", name:p.name}, "wm_masterplan").then(function(d2){
          if(d2.error){ toast(d2.error); mpGmBtn.disabled=false; return; }
          toast(p.name+" approved");
          openMasterPlan(p.name);
        }).catch(function(){ toast("Could not approve"); mpGmBtn.disabled=false; });
      };
      box.querySelectorAll(".mp-actrow").forEach(function(tr){
        tr.onclick=function(ev){
          var t=ev.target;
          while(t && t!==tr){ if(t.tagName==="BUTTON"||t.tagName==="A"||t.tagName==="INPUT"||t.tagName==="SELECT") return; t=t.parentNode; }
          var i=parseInt(tr.getAttribute("data-ai"),10);
          var dr=box.querySelector('.mp-actdetail[data-ad="'+i+'"]');
          var open=dr && dr.style.display!=="none";
          box.querySelectorAll(".mp-actdetail").forEach(function(x){ x.style.display="none"; });
          if(open || !dr) return;
          dr.style.display="";
          var panel=box.querySelector('.mp-consumers[data-panel="'+i+'"]');
          panel.innerHTML='<div class="empty">Loading…</div>';
          call({ action:"consumers", row: acts[i].name }, "wm_masterplan").then(function(cd){
            if(cd.error){ panel.innerHTML='<div class="empty">'+esc(cd.error)+'</div>'; return; }
            panel.innerHTML=pipelinePanel(cd, acts[i]);
          }).catch(function(e){ panel.innerHTML='<div class="empty">Could not load: '+esc(e.message)+'</div>'; });
        };
      });
    }).catch(function(e){ box.innerHTML='<div class="empty">Could not open: '+esc(e.message)+'</div>'; });
  }

  // ── one activity, traced the whole way down ───────────────────────────────
  // A budget line used to open into a list of the requests drawing on it, which
  // answered "who is holding this" and nothing else. The work does not stop being
  // interesting there: it gets crewed, worked, confirmed and paid, and the useful
  // question is where it stopped. The rail puts the quantity stages on one scale so
  // the step down between them is the attrition itself; crew and money are counted
  // in their own units and get no bar, because a bar would invite a comparison
  // across units that means nothing.
  function pipelinePanel(cd, act){
    var rows=cd.plans||[], st=cd.stages||{}, stale=cd.stale_drafts||[];
    var uom=act.uom||"", target=num(act.work_qty);
    var pct=function(v){ return target>0 ? Math.max(0,Math.min(100,(num(v)/target)*100)) : 0; };
    var stage=function(k,v,u,colour,bar,dim){
      return '<div class="mpp-st'+(dim?' void':'')+'" style="--sc:'+colour+'">'+
        '<span class="sk">'+esc(k)+'</span>'+
        '<span class="sv">'+v+'</span>'+
        '<span class="su">'+esc(u)+'</span>'+
        (bar==null?'':'<span class="sb"><i style="width:'+bar+'%"></i></span>')+
      '</div>';
    };
    var h='<div class="mpp">';
    h+='<div class="mpp-rail">'+
      stage("Planned for", fmt(target), uom, "#6b7280", 100, false)+
      stage("Requested", fmt(st.requested_qty), uom+" · "+Math.round(pct(st.requested_qty))+"% of plan",
            "#2563eb", pct(st.requested_qty), !num(st.requested_qty))+
      stage("Crewed", fmt(st.assigned_people), (st.assignments||0)+" assignment"+((st.assignments===1)?"":"s"),
            "#7c3aed", null, !num(st.assigned_people))+
      stage("Confirmed", fmt(st.done_qty), uom+" · "+Math.round(pct(st.done_qty))+"% of plan",
            "#0a7a43", pct(st.done_qty), !num(st.done_qty))+
      stage("Paid out", "KES "+fmt(st.paid_amount,0), (st.paid_people||0)+" worker"+((st.paid_people===1)?"":"s")+" paid",
            "#0f766e", null, !num(st.paid_amount))+
    '</div>';
    // name the gap rather than leaving it to be worked out from five figures
    var notes=[];
    if(!rows.length) notes.push("Nothing has been requested against this line yet.");
    else {
      if(!num(st.assigned_people)) notes.push("Requested, but nobody has been crewed onto it.");
      else if(!num(st.recorded_qty)) notes.push("Crewed, but no work has been recorded yet.");
      else if(num(st.done_qty) < num(st.recorded_qty))
        notes.push(fmt(num(st.recorded_qty)-num(st.done_qty))+" "+uom+" recorded but not yet confirmed"+
                   (st.drafts?(" — "+fmt(st.drafts)+" actual"+(st.drafts===1?"":"s")+" still in draft"):"")+".");
      if(st.awaiting_actuals) notes.push(fmt(st.awaiting_actuals)+" assignment"+
        (st.awaiting_actuals===1?"":"s")+" with nothing recorded against "+(st.awaiting_actuals===1?"it":"them")+".");
    }
    if(notes.length) h+='<div class="note" style="margin:-4px 0 12px">'+esc(notes.join(" "))+'</div>';
    if(!rows.length){ return h+'</div>'; }
    rows.forEach(function(r){
      var isStale = stale.indexOf(r.name)>-1;
      h+='<div class="mpp-req"><div class="mpp-reqh">'+
         '<b>'+esc(r.name)+'</b>'+
         '<span>'+esc(lbl(r.block_section))+'</span>'+
         '<span>'+esc(r.from_date)+' &rarr; '+esc(r.to_date)+'</span>'+
         stateTag(r.workflow_state)+
         (isStale?'<span class="mpd-used">stale draft &middot; still holding the line</span>':'')+
         '<span class="sp">'+fmt(r.quantity)+' '+esc(uom)+' &middot; KES '+fmt(r.total_cost,2)+
         ' &middot; '+esc(shortUser(r.requested_by))+'</span></div><div class="mpp-chain">';
      (r.assignments||[]).forEach(function(g){
        h+='<div class="mpp-link" style="--dc:#7c3aed"><span class="dot"></span>'+
           '<span class="lk">Crewed</span><span class="lb"><span class="ref">'+esc(g.name)+'</span> '+
           '<span class="mt">&middot; '+fmt(g.assigned_count)+' of '+fmt(g.planned_people)+' people &middot; '+
           esc(g.from_date)+' &rarr; '+esc(g.to_date)+' &middot; '+esc(g.workflow_state||"")+'</span></span></div>';
      });
      if(!(r.assignments||[]).length)
        h+='<div class="mpp-none">Not crewed yet — nobody can record work against this request until it is.</div>';
      (r.actuals||[]).forEach(function(a){
        var done=a.workflow_state==="CONFIRMED";
        h+='<div class="mpp-link" style="--dc:'+(done?"#0a7a43":"#a06000")+'"><span class="dot"></span>'+
           '<span class="lk">'+(done?"Confirmed":"Recorded")+'</span><span class="lb">'+
           '<span class="ref">'+esc(a.name)+'</span> <span class="mt">&middot; '+fmt(a.total_actual_qty)+' '+esc(uom)+
           ' &middot; '+fmt(a.actual_people)+' people &middot; KES '+fmt(a.total_payment,2)+
           ' &middot; '+esc(a.from_date)+' &middot; '+esc(shortUser(a.entered_by))+'</span>'+
           (done?'':'<br><span class="mt" style="color:var(--amber)">'+esc(a.workflow_state||"Draft")+
                 (num(a.custom_balance_qty)>0?(' &middot; '+fmt(a.custom_balance_qty)+' '+esc(uom)+
                  ' short of the request target, so it cannot be sent yet'):' &middot; not yet sent for approval')+
                 '</span>')+
           (a.custom_closed_early?'<br><span class="mt">closed early</span>':'')+
           '</span></div>';
      });
      if((r.assignments||[]).length && !(r.actuals||[]).length)
        h+='<div class="mpp-none">Crewed, but no work recorded against it yet.</div>';
      h+='</div></div>';
    });
    return h+'</div>';
  }

  // ── master plan: create / edit form ──────────────────────────────────
  // The server sources rate + cost itself from the Work Task Rate in force
  // on Period From (falling back to Task.custom_rate) -- never sent here,
  // only mirrored so the budget is visible before Save. man_days/days are
  // reporting fields only: nothing below treats them as a ceiling.
  var MPF = { editing:null, rows:[], catalog:[], catalogState:"nofarm", filter:"", clash:null, onSaved:null,
              leaders:[], leadersFarm:null, leadersState:"nofarm" };

  function mpStateTag(st){
    var k={"Draft":"draft","Pending Consultant":"consultant","Pending GM":"gm",
           "Approved":"approved","Rejected":"rejected"}[st]||"draft";
    return '<span class="mps '+k+'">'+esc(st||"—")+'</span>';
  }
  function mpFilteredCatalog(selected){
    var q=(MPF.filter||"").trim().toLowerCase();
    if(!q) return MPF.catalog;
    return MPF.catalog.filter(function(t){
      return t.name===selected ||
             (t.subject||"").toLowerCase().indexOf(q)>-1 ||
             (t.uom||"").toLowerCase().indexOf(q)>-1;
    });
  }
  function mpTaskOptions(selected){
    var top=esc(TX("top_singular","Farm")).toLowerCase();
    var lbl={nofarm:"— choose a "+top+" first —", loading:"— loading tasks… —",
             empty:"— no tasks on this "+top+"'s project —", error:"— could not load tasks —"}[MPF.catalogState]
             || "— select task —";
    var h='<option value="">'+lbl+'</option>';
    mpFilteredCatalog(selected).forEach(function(t){
      h+='<option value="'+esc(t.name)+'"'+(t.name===selected?' selected':'')+'>'+esc(t.subject)+'</option>';
    });
    return h;
  }
  // TEAM LEADER PICKER: only the farm's active team leaders (Team leaders tab).
  // A name the plan already carries stays selectable even if it has left the list;
  // the server refuses it on save, and the message says why.
  function mpLeaderOptions(selected){
    var top=esc(TX("top_singular","Farm")).toLowerCase();
    var lbl={nofarm:"— choose a "+top+" first —", loading:"— loading… —", error:"— could not load —",
             empty:"— none set up —"}[MPF.leadersState] || "— pick —";
    var h='<option value="">'+lbl+'</option>', seen=false;
    MPF.leaders.forEach(function(l){
      if(l.user===selected) seen=true;
      h+='<option value="'+esc(l.user)+'"'+(l.user===selected?' selected':'')+'>'+esc(l.full_name||l.user)+'</option>';
    });
    if(selected && !seen) h+='<option value="'+esc(selected)+'" selected>'+esc(selected)+' (not on the list)</option>';
    return h;
  }
  function mpRefreshLeaders(){
    var fs=el("mpf-farm"); if(!fs) return;
    var farm=fs.value;
    if(!farm){ MPF.leaders=[]; MPF.leadersFarm=null; MPF.leadersState="nofarm"; mpRenderRows(); return; }
    if(MPF.leadersFarm===farm && MPF.leadersState==="ok") return;
    MPF.leadersState="loading"; MPF.leadersFarm=farm; mpRenderRows();
    call({action:"tl_list", farm:farm}, "wm_masterplan").then(function(d){
      if(el("mpf-farm") && el("mpf-farm").value!==farm) return;   // farm changed meanwhile
      if(d.error){ MPF.leaders=[]; MPF.leadersState="error"; toast(d.error); }
      else {
        MPF.leaders=(d.leaders||[]).filter(function(l){ return l.active && l.enabled; });
        MPF.leadersState=MPF.leaders.length?"ok":"empty";
      }
      mpRenderRows();
      var nb=el("mpf-tlnote");
      if(nb) nb.style.display = MPF.leadersState==="empty" ? "" : "none";
    }).catch(function(){ MPF.leaders=[]; MPF.leadersState="error"; mpRenderRows(); });
  }
  function mpCatalogEntry(task){
    for(var i=0;i<MPF.catalog.length;i++){ if(MPF.catalog[i].name===task) return MPF.catalog[i]; }
    return null;
  }
  function mpRowMarkup(r,i){
    var c=mpCatalogEntry(r.task);
    var rate=c?c.rate:0, unit=c?(c.uom||""):"";
    var cost=(r.work_qty||0)*rate;
    return '<tr data-i="'+i+'">'+
      '<td><select class="mpf-r-task" data-i="'+i+'">'+mpTaskOptions(r.task)+'</select></td>'+
      '<td><select class="mpf-r-tl'+(r.task&&!r.team_leader?' mpf-need':'')+'" data-i="'+i+'">'+mpLeaderOptions(r.team_leader)+'</select></td>'+
      '<td><input type="number" class="mpf-r-md" data-i="'+i+'" min="0" step="any" placeholder="0" value="'+(r.man_days||"")+'">'+
        (c&&c.daily_target?('<span class="mpf-std">'+fmt(c.daily_target)+' '+esc(c.uom||"")+'/day</span>'):
                            (c?'<span class="mpf-std">no daily target set</span>':''))+'</td>'+
      '<td><input type="number" class="mpf-r-days" data-i="'+i+'" min="0" step="1" placeholder="0" value="'+(r.days||"")+'"></td>'+
      '<td><input type="number" class="mpf-r-qty" data-i="'+i+'" min="0" step="any" placeholder="0" value="'+(r.work_qty||"")+'"></td>'+
      '<td class="mpf-unit mpf-r-unit" data-i="'+i+'">'+esc(unit||"—")+'</td>'+
      '<td class="mpf-derived'+(c?" set":"")+' mpf-r-rate" data-i="'+i+'">'+(c?fmt(rate,6):"—")+'</td>'+
      '<td class="mpf-cost mpf-r-cost" data-i="'+i+'">'+(c&&cost?("KES "+fmt(cost,2)):"—")+'</td>'+
      '<td><button type="button" class="mpf-rm mpf-r-remove" data-i="'+i+'" title="Remove this activity" aria-label="Remove">&times;</button></td>'+
    '</tr>';
  }
  function mpRenderRows(){
    var tb=el("mpf-rows"); if(!tb) return;
    var cnt=el("mpf-count");
    if(cnt){
      var tot=MPF.catalog.length, shown=mpFilteredCatalog(null).length;
      cnt.textContent = !tot ? "" : ((MPF.filter||"").trim()
        ? (fmt(shown)+" of "+fmt(tot)+" activities")
        : (fmt(tot)+" activities"));
    }
    tb.innerHTML=MPF.rows.length
      ? MPF.rows.map(mpRowMarkup).join("")
      : '<tr><td colspan="9"><div class="mpf-empty"><b>No activities yet</b>'+
        'Add the activities this '+esc(TX("top_singular","Farm")).toLowerCase()+' may plan in this period, and how much work each may cover.</div></td></tr>';
    mpWireRows();
    mpUpdateTotals();
  }
  function mpRenderRowCalc(i){
    var r=MPF.rows[i]; var c=mpCatalogEntry(r.task);
    var rate=c?c.rate:0, unit=c?(c.uom||""):"";
    var cost=(r.work_qty||0)*rate;
    // man-days are what the quantity is worth in labour: quantity / daily target.
    // Typed over freely -- some work does not match the standard -- but correct
    // by default, and the same arithmetic the planner uses.
    if(c && c.daily_target>0 && !MPF.rows[i].md_touched){
      MPF.rows[i].man_days = Math.round((MPF.rows[i].work_qty||0)/c.daily_target*100)/100;
      var mdi=document.querySelector('.mpf-r-md[data-i="'+i+'"]');
      if(mdi) mdi.value = MPF.rows[i].man_days || "";
    }
    var tb=el("mpf-rows"); if(!tb) return;
    var u=tb.querySelector('.mpf-r-unit[data-i="'+i+'"]'); if(u) u.textContent=unit||"—";
    var rt=tb.querySelector('.mpf-r-rate[data-i="'+i+'"]'); if(rt) rt.textContent=c?fmt(rate,6):"—";
    var co=tb.querySelector('.mpf-r-cost[data-i="'+i+'"]'); if(co) co.textContent=c?fmt(cost,2):"—";
  }
  function mpWireRows(){
    var tb=el("mpf-rows"); if(!tb) return;
    tb.querySelectorAll(".mpf-r-task").forEach(function(s){
      s.onchange=function(){ var i=parseInt(this.getAttribute("data-i"),10); MPF.rows[i].task=this.value; mpRenderRowCalc(i); mpUpdateTotals(); };
    });
    tb.querySelectorAll(".mpf-r-tl").forEach(function(s){
      s.onchange=function(){ var i=parseInt(this.getAttribute("data-i"),10); MPF.rows[i].team_leader=this.value;
        this.classList.toggle("mpf-need", !this.value); };
    });
    tb.querySelectorAll(".mpf-r-md").forEach(function(s){
      s.oninput=function(){ var i=parseInt(this.getAttribute("data-i"),10);
        MPF.rows[i].man_days=parseFloat(this.value)||0; MPF.rows[i].md_touched=1; };
    });
    tb.querySelectorAll(".mpf-r-days").forEach(function(s){
      s.oninput=function(){ var i=parseInt(this.getAttribute("data-i"),10); MPF.rows[i].days=parseFloat(this.value)||0; };
    });
    tb.querySelectorAll(".mpf-r-qty").forEach(function(s){
      s.oninput=function(){ var i=parseInt(this.getAttribute("data-i"),10); MPF.rows[i].work_qty=parseFloat(this.value)||0; mpRenderRowCalc(i); mpUpdateTotals(); };
    });
    tb.querySelectorAll(".mpf-r-remove").forEach(function(b){
      b.onclick=function(){ var i=parseInt(this.getAttribute("data-i"),10); MPF.rows.splice(i,1); mpRenderRows(); };
    });
  }
  function mpUpdateTotals(){
    var t=el("mpf-totals"); if(!t) return;
    var md=0, cost=0;
    MPF.rows.forEach(function(r){
      md+=r.man_days||0;
      var c=mpCatalogEntry(r.task);
      if(c) cost+=(r.work_qty||0)*c.rate;
    });
    t.innerHTML='<div><span class="tk">Activities</span><span class="tv">'+fmt(MPF.rows.length)+'</span></div>'+
      '<div><span class="tk">Man days</span><span class="tv">'+fmt(md)+'</span></div>'+
      '<div><span class="tk">Planned value</span><span class="tv">KES '+fmt(cost,2)+'</span></div>';
  }
  function mpRefreshCatalog(){
    var fs=el("mpf-farm"), fr=el("mpf-from");
    if(!fs || !fr) return;
    var farm=fs.value, from=fr.value;
    // the farm alone is enough to list the tasks; Period From only decides WHICH
    // rate is shown, so waiting for both left the picker empty with no reason given
    if(!farm){ MPF.catalog=[]; MPF.catalogState="nofarm"; mpRenderRows(); return; }
    MPF.catalogState="loading"; mpRenderRows();
    call({action:"pickable_tasks", farm:farm, period_from:from||""}, "wm_masterplan").then(function(d){
      if(d.error){ toast(d.error); MPF.catalog=[]; MPF.catalogState="error"; }
      else { MPF.catalog=d.tasks||[]; MPF.catalogState=MPF.catalog.length?"ok":"empty"; }
      if(MPF.seedTouch){ mpSeedTouched(); MPF.seedTouch=false; }
      mpRenderRows();
    }).catch(function(){
      MPF.catalog=[]; MPF.catalogState="error"; MPF.seedTouch=false; mpRenderRows();
      toast("Could not load tasks for this "+TX("top_singular","Farm").toLowerCase());
    });
  }
  function mpSeedTouched(){
    // A reopened plan's rows carry no record of whether Man Days was typed over --
    // that flag lived only in the browser and was never sent to the server. Rebuild
    // it once the catalog (and its daily targets) has actually loaded: a stored
    // figure that still matches the derivation was never overridden, so leave it
    // derivable -- if quantity changes later, man-days should follow it. A stored
    // figure that differs was a deliberate choice and must survive later edits.
    MPF.rows.forEach(function(r){
      if(r.md_touched) return;
      var c=mpCatalogEntry(r.task);
      if(!c || !(c.daily_target>0)) return;
      var derived=Math.round((r.work_qty||0)/c.daily_target*100)/100;
      if(Math.abs((r.man_days||0)-derived) > 0.005) r.md_touched=1;
    });
  }
  function mpFormShell(){
    return '<div class="mpf-card">'+
      '<div class="mpf-head">'+
        '<div>'+
          '<div class="mpf-eyebrow">Work Management</div>'+
          '<div class="mpf-title" id="mpf-title">New master plan</div>'+
          '<div class="mpf-sub">One '+esc(TX("top_singular","Farm")).toLowerCase()+', one period. Every activity you list here becomes plannable '+
            'once the consultants and the GM approve it &mdash; and nothing outside this list can be planned at all.</div>'+
        '</div>'+
        '<button type="button" class="mpf-x" id="mpf-x" title="Close" aria-label="Close">&times;</button>'+
      '</div>'+
      '<div class="mpf-body">'+
        '<div class="mpf-grid">'+
          '<div><label class="fl" for="mpf-farm">'+esc(TX("top_singular","Farm"))+'</label><select id="mpf-farm"><option value="">— select '+esc(TX("top_singular","Farm")).toLowerCase()+' —</option></select></div>'+
          // A farm may hold more than one plan over the same dates, and the number
          // alone cannot tell them apart. Optional: a farm with one plan needs none.
          '<div><label class="fl" for="mpf-plan-name">Purpose</label><input type="text" id="mpf-plan-name" placeholder="Field operations, Replanting&hellip;" autocomplete="off"></div>'+
          '<div><label class="fl" for="mpf-from">Period from</label><input type="date" id="mpf-from"></div>'+
          '<div><label class="fl" for="mpf-to">Period to</label><input type="date" id="mpf-to"></div>'+
        '</div>'+
        '<div class="mpf-clash" id="mpf-clash" style="display:none"></div>'+
        '<div class="mpf-clash" id="mpf-tlnote" style="display:none"><b>This '+esc(TX("top_singular","Farm")).toLowerCase()+
          ' has no team leaders set up.</b> Every activity needs one. Ask the farm manager or the GM to add them in the '+
          '<b>Team leaders</b> tab.</div>'+
        '<div class="mpf-sechrow">'+
          '<div class="sech">Activities &amp; budget</div>'+
          '<div class="mpf-find">'+
            '<input type="search" id="mpf-find" placeholder="Filter activities&hellip;" autocomplete="off">'+
            '<span class="mpf-count" id="mpf-count"></span>'+
          '</div>'+
        '</div>'+
        '<div class="mpf-tablewrap">'+
          '<table><thead><tr>'+
            '<th style="width:26%">Activity</th>'+
            '<th style="width:16%">Team leader</th>'+
            '<th class="n" style="width:8%">Man days</th>'+
            '<th class="n" style="width:8%">Days</th>'+
            '<th class="n" style="width:10%">Work qty</th>'+
            '<th style="width:7%">Unit</th>'+
            '<th class="n" style="width:10%">Rate</th>'+
            '<th class="n" style="width:13%">Cost</th>'+
            '<th style="width:34px"></th>'+
          '</tr></thead><tbody id="mpf-rows"></tbody></table>'+
        '</div>'+
        '<button type="button" class="mpf-add" id="mpf-addrow">+ Add activity</button>'+
        '<div class="mpf-note">Unit, rate and cost come from the server &mdash; the rate is the one in force on '+
          '<b>Period from</b>, and it is frozen onto the line when you save. <b>Work qty</b> and <b>cost</b> are what '+
          'the planned value is enforced against. Man days and days are recorded for reporting and never cap anything.</div>'+
      '</div>'+
      '<div class="mpf-foot">'+
        '<div class="mpf-tot" id="mpf-totals"></div>'+
        '<div class="btns">'+
          '<button type="button" class="btn" id="mpf-cancel">Cancel</button>'+
          '<button type="button" class="btn" id="mpf-save">Save draft</button>'+
          '<button type="button" class="btn solid" id="mpf-submit">Save &amp; submit for review</button>'+
        '</div>'+
      '</div>'+
    '</div>';
  }
  function mpCloseForm(){
    var dlg=el("mp-formdialog"); if(!dlg) return;
    dlg.style.display="none"; dlg.innerHTML="";
  }
  function mpCollectPayload(){
    var farm=el("mpf-farm").value, from=el("mpf-from").value, to=el("mpf-to").value;
    var acts=MPF.rows.filter(function(r){ return r.task; }).map(function(r){
      return { task:r.task, team_leader:r.team_leader||"", man_days:r.man_days||0, days:r.days||0, work_qty:r.work_qty||0 };
    });
    return { farm:farm, period_from:from, period_to:to, acts:acts,
             plan_name:((el("mpf-plan-name")||{}).value||"").trim() };
  }
  function mpDoSave(submitAfter, saveBtn, submitBtn){
    var p=mpCollectPayload();
    var missing=[];
    if(!p.farm) missing.push("select a "+TX("top_singular","Farm").toLowerCase());
    if(!p.period_from || !p.period_to) missing.push("set the period");
    if(!p.acts.length) missing.push("add at least one activity with a task");
    var noTl=p.acts.filter(function(a){ return !a.team_leader; }).length;
    if(noTl) missing.push("pick a team leader for "+noTl+" activit"+(noTl===1?"y":"ies"));
    if(missing.length){ toast("To save: "+missing.join(" · ")); return; }
    saveBtn.disabled=true; submitBtn.disabled=true;
    var args={ action:"save", farm:p.farm, plan_name:p.plan_name,
               period_from:p.period_from, period_to:p.period_to,
               activities:JSON.stringify(p.acts) };
    if(MPF.editing) args.name=MPF.editing;
    // the server is the only real gate here -- overlap with an approved plan,
    // duplicate tasks, an out-of-order period, all come back as d.error text,
    // surfaced verbatim rather than pre-guessed client-side
    call(args, "wm_masterplan").then(function(d){
      if(d.error){ toast(d.error); saveBtn.disabled=false; submitBtn.disabled=false; return; }
      var savedName=d.name;
      // a correction to a plan under review, or to an approved one, is not a draft
      // -- saying "Draft saved" about it suggested the plan had been sent backwards
      var wasCorrection = d.reviewed_in_place || d.edited_after_approval;
      if(!submitAfter || wasCorrection){
        toast(wasCorrection
          ? (savedName+" corrected"+(d.edited_after_approval?" (approved plan updated)":
             " — still with its reviewers"))
          : ("Draft saved: "+savedName));
        mpCloseForm();
        if(typeof MPF.onSaved==="function") MPF.onSaved(savedName);
        return;
      }
      call({action:"submit_for_review", name:savedName}, "wm_masterplan").then(function(sd){
        if(sd.error){ toast("Saved as Draft, but could not submit: "+sd.error); saveBtn.disabled=false; submitBtn.disabled=false; return; }
        toast(savedName+" saved and submitted for review");
        mpCloseForm();
        if(typeof MPF.onSaved==="function") MPF.onSaved(savedName);
      }).catch(function(e){ toast("Saved, but the submit failed: "+(e&&e.message?e.message:"unknown"));
                            saveBtn.disabled=false; submitBtn.disabled=false; });
    }).catch(function(e){ toast(e && e.message ? e.message : "Could not save");
                          saveBtn.disabled=false; submitBtn.disabled=false; });
  }
  function mpOpenForm(existingName, onSaved){
    var dlg=el("mp-formdialog"); if(!dlg) return;
    MPF.editing=existingName||null;
    MPF.rows=[]; MPF.catalog=[]; MPF.filter=""; MPF.clash=null; MPF.seedTouch=false;
    MPF.leaders=[]; MPF.leadersFarm=null; MPF.leadersState="nofarm";
    MPF.state=null;   // the workflow state of the plan being edited, once known
    MPF.onSaved=onSaved||loadMasterPlans;
    dlg.innerHTML=mpFormShell();
    dlg.style.display="flex";
    var farms=(MP.roles&&MP.roles.farms)||[];
    var fs=el("mpf-farm");
    farms.forEach(function(f){ var o=document.createElement("option"); o.value=f; o.textContent=f; fs.appendChild(o); });
    function shut(){ mpCloseForm(); }
    el("mpf-x").onclick=shut; el("mpf-cancel").onclick=shut;
    dlg.onclick=function(ev){ if(ev.target===dlg) shut(); };
    el("mpf-addrow").onclick=function(){ MPF.rows.push({task:"",team_leader:"",man_days:0,days:0,work_qty:0}); mpRenderRows(); };
    fs.onchange=function(){ mpRefreshCatalog(); mpRefreshLeaders(); chkPeriod(); };
    var chkPeriod=function(){
      var fm=el("mpf-farm").value, a=el("mpf-from").value, b=el("mpf-to").value;
      var bar=el("mpf-clash"); if(!bar) return;
      if(!fm||!a||!b){ bar.style.display="none"; MPF.clash=null; mpSaveState(); return; }
      call({action:"period_free", farm:fm, period_from:a, period_to:b,
            name:MPF.editing||""}, "wm_masterplan").then(function(d){
        if(d.free){ bar.style.display="none"; MPF.clash=null; }
        else {
          MPF.clash=d.clash;
          bar.style.display="";
          bar.innerHTML='<b>'+esc(fm)+' already has a master plan for these dates.</b> '+
            esc(d.clash)+' covers '+esc(d.clash_from)+' &rarr; '+esc(d.clash_to)+
            ' ('+esc(d.clash_state)+'). A '+esc(TX("top_singular","Farm")).toLowerCase()+' has one budget per period &mdash; put this work on '+
            esc(d.clash)+', or choose dates outside it.';
        }
        mpSaveState();
      });
    };
    el("mpf-from").onchange=function(){ mpRefreshCatalog(); chkPeriod(); };
    el("mpf-to").onchange=chkPeriod;
    var findBox=el("mpf-find");
    if(findBox){
      // narrows every task picker at once; a row's own selection always stays in
      // its list, so typing can never quietly drop an activity already chosen
      findBox.oninput=function(){ MPF.filter=this.value; mpRenderRows(); };
      findBox.onkeydown=function(ev){ if(ev.key==="Escape"){ this.value=""; MPF.filter=""; mpRenderRows(); } };
    }
    var saveBtn=el("mpf-save"), submitBtn=el("mpf-submit");
    // SUBMITTING IS ONLY THE RAISER'S MOVE, AND ONLY FROM DRAFT OR REJECTED.
    // A consultant or the GM correcting a plan already under review is editing it
    // in place -- the server keeps the workflow state exactly where it is and does
    // not send it back to the raiser. Offering "save & submit" there produced a
    // save followed by a refusal ("only a Draft or Rejected master plan can be
    // submitted"), which read as the correction having failed when it had saved.
    var mpCanSubmit=function(){
      return !MPF.editing || MPF.state==="Draft" || MPF.state==="Rejected";
    };
    var mpShapeButtons=function(){
      if(mpCanSubmit()){
        submitBtn.style.display="";
        saveBtn.textContent="Save draft";
        return;
      }
      submitBtn.style.display="none";
      saveBtn.textContent = (MPF.state==="Approved") ? "Save correction" : "Save correction for review";
      saveBtn.title = (MPF.state==="Approved")
        ? "This plan is approved. The correction is written straight to it."
        : "This plan is with its reviewers. The correction is saved in place and it stays at "+MPF.state+".";
    };
    var mpSaveState=function(){
      var bad=!!MPF.clash;
      saveBtn.disabled=bad; submitBtn.disabled=bad;
      saveBtn.title = bad ? "This period already has a master plan" : (saveBtn.title||"");
    };
    saveBtn.onclick=function(){ mpDoSave(false, saveBtn, submitBtn); };
    submitBtn.onclick=function(){ mpDoSave(true, saveBtn, submitBtn); };
    if(existingName){
      el("mpf-title").textContent="Edit "+existingName;
      call({action:"get", name:existingName}, "wm_masterplan").then(function(d){
        if(d.error){ toast(d.error); shut(); return; }
        var p=d.plan;
        MPF.state=p.workflow_state;
        mpShapeButtons();
        el("mpf-title").textContent =
          mpCanSubmit() ? ("Edit "+existingName)
                        : ("Correct "+existingName+" · "+(p.workflow_state||""));
        fs.value=p.farm;
        if(el("mpf-plan-name")) el("mpf-plan-name").value=p.plan_name||"";
        el("mpf-from").value=isodate(p.period_from);
        el("mpf-to").value=isodate(p.period_to);
        MPF.rows=(d.activities||[]).map(function(a){
          return { task:a.task, team_leader:a.team_leader||"", man_days:a.man_days||0, days:a.days||0, work_qty:a.work_qty||0 };
        });
        MPF.seedTouch=true;
        mpRefreshCatalog();
        mpRefreshLeaders();
      }).catch(function(){ toast("Could not load plan for editing"); shut(); });
    } else {
      el("mpf-title").textContent="New master plan";
      MPF.rows=[{task:"",team_leader:"",man_days:0,days:0,work_qty:0}];
      mpRenderRows();
    }
  }

  // what may be planned depends on the DATES, not just the farm: the budget that
  // governs 10-15 Aug is not necessarily the one governing the week after. Fetch
  // against the dates on screen so the picker and the cap can never disagree.
  function loadPlannableTasks(){
    var sel=el("f-task"); if(!sel || !ST.farm) return;
    var f=el("f-from").value, t=el("f-to").value;
    call({action:"tasks", farm:ST.farm, from_date:f||"", to_date:t||"",
          master_plan:ST.masterPlan||""}).then(function(d){
      ST.tasks=d.tasks||[];
      ST.lastTasks=d;
      ST.blocked = d.blocked_reason || null;
      ST.ggFor=undefined;   // figures are new, so the panel is rebuilt not patched
      var keep=sel.value;
      // TEAM LEADERS: a team leader picks from the activities they run (or stand
      // in for) on these dates. Everyone else -- clerks, supervisors -- still
      // sees every activity, each naming who leads it.
      var anyMine = ST.tasks.some(function(x){ return x.mine; });
      var mineBox = el("f-mine-wrap");
      if(!mineBox){
        mineBox=document.createElement("label");
        mineBox.id="f-mine-wrap";
        mineBox.style.cssText="display:none;font-size:11px;margin-top:4px;gap:5px;align-items:center";
        mineBox.innerHTML='<input type="checkbox" id="f-mine"> Only activities I lead';
        sel.parentNode.insertBefore(mineBox, sel.nextSibling);
        el("f-mine").onchange=function(){ ST.mineOnly=el("f-mine").checked; loadPlannableTasks(); };
      }
      mineBox.style.display = anyMine ? "flex" : "none";
      if(ST.mineOnly===undefined && anyMine) ST.mineOnly=true;
      if(el("f-mine")) el("f-mine").checked = !!(anyMine && ST.mineOnly);
      if(anyMine && ST.mineOnly){
        ST.tasks = ST.tasks.filter(function(x){ return x.mine || x.name===keep; });
      }
      sel.innerHTML='<option value="">'+
        (d.blocked_reason ? "— nothing can be planned for these dates —" : "— select task —")+
        '</option>';
      ST.tasks.forEach(function(x){
        var o=document.createElement("option");
        o.value=x.name;
        var who = x.mine ? " · yours" : (x.acting_leader ? " · "+(x.acting_name||String(x.acting_leader).split("@")[0]) : "");
        o.textContent=x.subject+" · "+fmt(x.remaining_qty)+" "+(x.uom||"")+" / KES "+fmt(x.remaining_cost,0)+" left"+who;
        if(x.exhausted){ o.disabled=true; o.textContent=x.subject+" · fully planned"+who; }
        sel.appendChild(o);
      });
      if(keep) sel.value=keep;
      renderPeriodBar(d);
      recalc();
    });
  }

  // Every activity this farm may still plan, with the chosen one sized up and
  // showing what the quantity being typed would take out of it. The cap the
  // server enforces at submit is computed from these same figures, so the bar
  // can never promise room that the refusal then denies.
  // the activity the panel is currently built around, and what a request would
  // take out of it: the quantity being typed, less whatever an edited request
  // already holds, since that part is counted in "left" and is not a new draw
  function budgetDraw(){
    var list=ST.tasks||[], sel=null;
    for(var i=0;i<list.length;i++){ if(list[i].name===ST.task){ sel=list[i]; break; } }
    if(!sel) return null;
    var qty=parseFloat(el("f-qty").value)||0;
    var offQ=0, offC=0;
    if(ST.editingPlan && ST.editTask===sel.name){ offQ=num(ST.editQty); offC=num(ST.editCost); }
    return {task:sel, draw_qty:qty-offQ, draw_cost:qty*num(sel.rate)-offC, qty:qty};
  }

  function renderBudgetPanel(){
    var box=el("f-gauge"); if(!box) return;
    var list=ST.tasks||[];
    if(!list.length){ box.innerHTML=""; ST.ggFor=undefined; return; }
    var d=budgetDraw();
    var h='';
    if(d){
      h+='<div id="f-ggmain">'+
         gauge({label:d.task.subject, size:"lg", uom:d.task.uom,
                qty_total:d.task.work_qty, qty_left:d.task.remaining_qty,
                cost_total:d.task.budget_cost, cost_left:d.task.remaining_cost,
                draw_qty:d.draw_qty, draw_cost:d.draw_cost})+'</div>'+
         '<div class="ggp-over" id="f-ggover" style="display:none"></div>';
    } else {
      h+='<div class="ggp-lead">Planned value left &mdash; pick what you are planning</div>';
    }
    h+='<div class="ggp-list">';
    list.forEach(function(t){
      h+='<button type="button" class="ggp-row'+(d&&d.task.name===t.name?" on":"")+'"'+
         (t.exhausted?' disabled':'')+' data-gt="'+esc(t.name)+'">'+
         gauge({label:t.subject, size:"sm", uom:t.uom,
                qty_total:t.work_qty, qty_left:t.remaining_qty,
                cost_total:t.budget_cost, cost_left:t.remaining_cost})+
         '</button>';
    });
    box.innerHTML='<div class="ggp">'+h+'</div></div>';   // closes .ggp-list, then .ggp
    box.querySelectorAll("[data-gt]").forEach(function(b){
      b.onclick=function(){
        var s=el("f-task"); s.value=b.getAttribute("data-gt"); onTask.call(s);
      };
    });
    ST.ggFor = d ? d.task.name : null;
    ggPaint(box);
    updateBudgetDraw();
  }

  // Typing a quantity only moves one bar, so patch it in place -- the width
  // transition then reads as the budget draining, which is what it is.
  function updateBudgetDraw(){
    var box=el("f-gauge"); if(!box) return;
    var d=budgetDraw();
    // rebuild only when the panel is showing something else -- renderBudgetPanel
    // sets ggFor before calling back here, so this cannot bounce between the two
    if(ST.ggFor !== (d?d.task.name:null)){ renderBudgetPanel(); return; }
    if(!d) return;
    var main=el("f-ggmain");
    if(main) ggApply(main.querySelector(".gg"), {
      uom:d.task.uom, qty_total:d.task.work_qty, qty_left:d.task.remaining_qty,
      cost_total:d.task.budget_cost, cost_left:d.task.remaining_cost,
      draw_qty:d.draw_qty, draw_cost:d.draw_cost});
    var warn=el("f-ggover");
    if(warn){
      var overQ = num(d.task.remaining_qty)-d.draw_qty < 0;
      var overC = num(d.task.remaining_cost)-d.draw_cost < 0;
      if(d.qty>0 && (overQ||overC)){
        warn.style.display="block";
        warn.innerHTML='The plan does not have room for this much. Lower the quantity, '+
          'or have '+esc(d.task.subject)+' raised in the master plan before submitting.';
      } else { warn.style.display="none"; warn.innerHTML=""; }
    }
  }

  // every budget the farm has, so a period is chosen from what exists rather than
  // typed and then refused. The active one is the budget the dates currently sit in.
  function loadBudgets(){
    if(!ST.farm){ ST.budgets=[]; renderPeriodBar(ST.lastTasks||{}); return; }
    call({action:"budgets", farm:ST.farm}).then(function(d){
      ST.budgets=d.budgets||[];
      renderPeriodBar(ST.lastTasks||{});
    });
  }

  // A master plan can budget a whole month; a request under it is usually a week.
  // Choosing a plan therefore bounds the request rather than replacing it: the
  // date inputs get the plan's period as min/max so the picker itself will not
  // stray outside, and dates already inside the plan are left exactly as they
  // were. Only dates that hang outside are moved, and only to the nearest edge.
  //
  // The server never asked for more than this -- `tasks` looks for a plan with
  // period_from <= from_date AND period_to >= to_date, which is containment. The
  // screen was the only thing insisting on the whole period.
  function boundDatesToPlan(pf, pt){
    ["f-from","f-to"].forEach(function(id){
      var e=el(id); if(!e) return;
      e.min=pf; e.max=pt;
    });
    var f=el("f-from"), t=el("f-to");
    if(!f||!t) return;
    if(!f.value || !t.value){
      // nothing entered, so there is no intent to preserve
      f.value=pf; t.value=pt; return;
    }
    if(f.value < pf) f.value=pf;
    if(t.value > pt) t.value=pt;
    if(t.value < f.value) t.value=f.value;
  }

  // The working-days slider sets `to` from `from` plus a count, which can run
  // past the plan's end and drop the request back into "these dates cannot be
  // planned" with nothing on screen saying which edge it crossed.
  function clampToPlanEnd(){
    var t=el("f-to");
    if(t && t.max && t.value > t.max) t.value=t.max;
  }

  // What a task is called, not what it is filed under. Every read returns a Task
  // docname, and where Task autoname is a series that docname is
  // "TASK-2026-00031" -- which is what these tables were showing. TASK_NAMES is
  // fetched once per screen load; the fallback keeps a site whose tasks are named
  // by subject looking exactly as it did.
  var TASK_NAMES = {};
  function taskName(t){ return (t && TASK_NAMES[t]) || t || ""; }

  function renderPeriodBar(d){
    var bar=el("f-mpperiod"), txt=el("f-mptext"), btn=el("f-usemp");
    if(!bar) return;
    var buds=ST.budgets||[];
    var active=d.master_plan||null;
    var f=el("f-from").value, t=el("f-to").value;
    if(!buds.length){
      // no budget at all for this farm: nothing here can be planned, and saying so
      // plainly beats an empty task list the person is left to interpret
      bar.style.display=""; bar.className="mp-period out"; btn.style.display="none";
      txt.innerHTML='<b>'+esc(ST.farm||("This "+TX("top_singular","Farm").toLowerCase()))+' cannot be planned yet.</b> '+
        'Work is capped by an approved master plan, and this '+esc(TX("top_singular","Farm")).toLowerCase()+' has none'+
        (d.pending_plan ? (' &mdash; '+esc(d.pending_plan)+' is still at '+esc(d.pending_plan_state)+
                           ', so planning opens when it is approved.')
                        : '. Someone with the farm manager, HR head or GM role raises one '+
                          'from the Master plan tab, and the GM approves it.');
      return;
    }
    bar.style.display=""; btn.style.display="none";
    var covering = buds.filter(function(b){ return (!f||f>=b.period_from) && (!t||t<=b.period_to); });
    var inside = covering.length>0;
    // Exactly one plan covers these dates, so there is nothing to choose and
    // nothing changes for a farm with a single budget. Two or more and the choice
    // is the person's; leaving it unset is what makes the server ask for it.
    if(covering.length===1) ST.masterPlan = covering[0].name;
    else if(covering.length!==1 && ST.masterPlan &&
            !covering.filter(function(b){ return b.name===ST.masterPlan; }).length) ST.masterPlan = "";
    bar.className = inside ? "mp-period" : "mp-period out";
    var h = (inside
      ? "Plan period &mdash; the request must fit inside one:"
      : "<b>These dates cannot be planned.</b> A request has to sit wholly inside one "+
        "approved plan period, and "+esc(ST.farm||("this "+TX("top_singular","Farm").toLowerCase()))+"&rsquo;s plans are below. "+
        "Pick one to plan inside it:") + "<div class=\"mp-buds\">";
    buds.forEach(function(b){
      var on = (active===b.name) || (b.period_from===f && b.period_to===t);
      h += '<button type="button" class="bud'+(on?" on":"")+'" data-bf="'+esc(b.period_from)+
           '" data-bt="'+esc(b.period_to)+'" data-bn="'+esc(b.name)+'">'+
           esc(b.plan_name||b.name)+
           '<span>'+esc(b.period_from)+' &rarr; '+esc(b.period_to)+
           ' · '+fmt(b.activities)+' activit'+(b.activities===1?"y":"ies")+'</span></button>';
    });
    txt.innerHTML = h+"</div>";
    bar.querySelectorAll("[data-bf]").forEach(function(x){
      x.onclick=function(){
        // Which plan, not only which dates. A farm may hold two plans over the
        // same days, budgeting the same activity from different money, so the
        // dates cannot say which budget this request draws down -- the person
        // choosing the chip can, and the answer travels with the request.
        ST.masterPlan = x.getAttribute("data-bn") || "";
        boundDatesToPlan(x.getAttribute("data-bf"), x.getAttribute("data-bt"));
        syncSlider(); recalc(); loadPlannableTasks();
      };
    });
  }

  function buildTabs(){
    var tabs=[["new","New Request"],["mine","My Requests"],["rej","Rejected"]];
    if(ST.roles && ST.roles.is_approver) tabs.push(["appr","Approvals"]);
    tabs.push(["mp","Master plan"]);
    if(ST.canRates) tabs.push(["rates","Rates"]);
    if(ST.canTL) tabs.push(["tl","Team leaders"]);
    var nav=el("wp-tabs"); nav.innerHTML="";
    tabs.forEach(function(t){
      var b=document.createElement("button");
      b.textContent=t[1]; b.setAttribute("data-tab",t[0]);
      b.onclick=function(){ showTab(t[0]); };
      nav.appendChild(b);
    });
    showTab("new");
  }
  function showTab(name){
    ["new","mine","rej","appr","week","mp","rates","tl"].forEach(function(n){ var p=el("p-"+n); if(p) p.classList.toggle("on", n===name); });
    document.querySelectorAll("#wp-tabs button").forEach(function(b){ b.setAttribute("aria-selected", b.getAttribute("data-tab")===name); });
    if(name==="mine") loadMine();
    if(name==="rej") loadRejected();
    if(name==="appr") loadAppr();
    if(name==="mp") loadMasterPlans();
    if(name==="rates") loadRates();
    if(name==="tl") loadTeamLeaders();
  }

  function initNew(meta){
    var fs=el("f-farm");
    fs.innerHTML='<option value="">— select '+esc(TX("top_singular","Farm")).toLowerCase()+' —</option>';
    meta.farms.forEach(function(f){ var o=document.createElement("option"); o.value=f; o.textContent=f; fs.appendChild(o); });
    fs.onchange=onFarm;
    el("f-block").onchange=function(){ if(this.value){ ST.picked[this.value]=true; this.value=''; } syncBlockGrid(); recalc(); };
    el("f-task").onchange=onTask;
    el("f-qty").oninput=recalc;
    el("f-from").onchange=function(){ syncSlider(); recalc(); loadPlannableTasks(); };
    el("f-to").onchange=function(){ syncSlider(); recalc(); loadPlannableTasks(); };
    el("f-slider").oninput=onSlider;
    el("f-from").value=today();
    el("f-to").value=addDays(today(),6);
    el("b-draft").onclick=function(){ doSubmit(0); };
    el("b-submit").onclick=function(){ doSubmit(1); };
    syncSlider();
  }

  function onFarm(){
    ST.farm=this.value; ST.picked={}; ST.task=null; ST.taskInfo=null; ST.masterPlan=""; ST.portion=null;
    el("f-block").innerHTML='<option value="">— loading —</option>';
    el("f-task").innerHTML='<option value="">— loading —</option>';
    el("f-blockgrid").innerHTML=""; el("f-kpi").textContent=""; el("f-picked").textContent="";
    if(!ST.farm){ recalc(); return; }
    call({action:"blocks",farm:ST.farm}).then(function(d){
      ST.blocks=d.blocks||[];
      var sel=el("f-block");
      sel.innerHTML='<option value="">— add a '+esc(TX("unit_singular","block")).toLowerCase()+' —</option>';
      ST.blocks.forEach(function(b){ var o=document.createElement("option"); o.value=b.name; o.textContent=b.label; sel.appendChild(o); });
      syncBlockGrid();
    });
    loadPlannableTasks();
    loadBudgets();
    recalc();
  }

  // ACTIVITY PORTIONS (2026-11-21): a split activity is raised against one team
  // leader's share -- only its blocks are offered, and its own remaining is shown
  function curPortion(){
    var t=ST.taskInfo; if(!t || !(t.portions||[]).length || !ST.portion) return null;
    for(var i=0;i<t.portions.length;i++){ if(t.portions[i].key===ST.portion) return t.portions[i]; }
    return null;
  }
  function renderPortionPick(){
    var sel=el("f-task"); if(!sel) return;
    var w=el("f-portion-wrap");
    if(!w){
      w=document.createElement("div"); w.id="f-portion-wrap"; w.style.cssText="display:none;margin-top:6px";
      w.innerHTML='<label class="fl" for="f-portion">Whose portion</label><select id="f-portion"></select>'+
        '<div id="f-portion-note" style="font-size:11px;color:var(--mute);margin-top:3px"></div>';
      var anchor=el("f-mine-wrap")||sel;
      anchor.parentNode.insertBefore(w, anchor.nextSibling);
      el("f-portion").onchange=function(){ ST.portion=this.value||null; portionNarrow(); };
    }
    var t=ST.taskInfo, parts=(t&&t.portions)||[];
    if(!parts.length){ w.style.display="none"; ST.portion=null; syncBlockGrid(); return; }
    if(ST.portion && !parts.some(function(x){ return x.key===ST.portion; })) ST.portion=null;
    if(!ST.portion){ var mine=parts.filter(function(x){ return x.mine; }); if(mine.length===1) ST.portion=mine[0].key; }
    el("f-portion").innerHTML='<option value="">— pick the team leader’s portion —</option>'+parts.map(function(x){
      return '<option value="'+esc(x.key)+'"'+(x.key===ST.portion?' selected':'')+(x.exhausted&&x.key!==ST.portion?' disabled':'')+'>'+
        esc(x.acting_name||x.acting_leader||x.team_leader)+(x.label?' ('+esc(x.label)+')':'')+' — '+
        esc((x.blocks||[]).map(blockLabel).join(", "))+' — '+(x.exhausted?'used up':fmt(x.remaining_qty)+' '+esc(t.uom||"")+' left')+'</option>';
    }).join("");
    w.style.display="block";
    portionNarrow();
  }
  function portionNarrow(){
    var pt=curPortion(), note=el("f-portion-note");
    if(pt){
      for(var k in ST.picked){ if(ST.picked[k] && pt.blocks.indexOf(k)<0) ST.picked[k]=false; }
      if(pt.blocks.length===1) ST.picked[pt.blocks[0]]=true;
      if(note) note.innerHTML='Left in this portion: <b>'+fmt(pt.remaining_qty)+' '+esc((ST.taskInfo||{}).uom||"")+
        '</b> / KES '+fmt(pt.remaining_cost,0)+' of '+fmt(pt.work_qty)+'. This work counts to '+esc(pt.acting_name||pt.acting_leader)+'.';
    } else if(note){ note.textContent = ((ST.taskInfo||{}).portions||[]).length ? "This activity is split between team leaders." : ""; }
    syncBlockGrid(); recalc();
  }

  function syncBlockGrid(){
    var g=el("f-blockgrid"); g.innerHTML="";
    var ptOnly=curPortion();
    ST.blocks.forEach(function(b){
      if(ptOnly && ptOnly.blocks.indexOf(b.name)<0) return;
      var d=document.createElement("div");
      d.className="bk"+(ST.picked[b.name]?" on":"");
      d.textContent=b.label;
      d.onclick=function(){ ST.picked[b.name]=!ST.picked[b.name]; syncBlockGrid(); recalc(); };
      g.appendChild(d);
    });
    var n=nBlocks();
    el("f-picked").innerHTML = n ? ("<b>"+n+"</b> "+esc(n>1?TX("unit_plural","blocks"):TX("unit_singular","block")).toLowerCase()+" selected: "+pickedList().map(blockLabel).map(esc).join(", ")) : "";
  }

  function onTask(){
    ST.task=this.value; ST.taskInfo=null;
    for(var i=0;i<ST.tasks.length;i++){ if(ST.tasks[i].name===ST.task){ ST.taskInfo=ST.tasks[i]; break; } }
    if(ST.taskInfo){
      el("f-kpi").innerHTML="Standard: <b>"+fmt(ST.taskInfo.daily_target)+" "+esc(ST.taskInfo.uom||"")+"/day</b> @ KES "+fmtRate(ST.taskInfo.rate)+" per "+esc(ST.taskInfo.uom||"unit");
    } else { el("f-kpi").textContent=""; }
    ST.portion=null;
    renderPortionPick();
    loadCompare();
    recalc();
  }

  function periodHours(){
    var f=el("f-from").value, t=el("f-to").value;
    if(!f||!t) return 0;
    var d=new Date(f+"T00:00:00"), e=new Date(t+"T00:00:00");
    if(isNaN(d)||isNaN(e)||e<d) return 0;
    var total=0, guard=0;
    while(d<=e && guard<400){
      var wd=d.getDay();
      if(wd===6) total+=6; else total+=8;
      d.setDate(d.getDate()+1); guard++;
    }
    return total;
  }
  function workingDays(){
    var f=el("f-from").value, t=el("f-to").value;
    if(!f||!t) return 0;
    var d=dayDiff(f,t)+1;
    return d>0?d:0;
  }
  function syncSlider(){
    var wd=workingDays(); var s=el("f-slider");
    if(wd>0){ if(wd>parseInt(s.max)) s.max=wd; s.value=wd; }
    el("f-wdlabel").textContent=wd;
  }
  function onSlider(){
    var wd=parseInt(this.value);
    el("f-wdlabel").textContent=wd;
    el("f-to").value=addDays(el("f-from").value||today(), wd-1);
    clampToPlanEnd();
    recalc();
  }

  function recalc(){
    var qty=parseFloat(el("f-qty").value)||0;
    var wd=workingDays();
    var info=ST.taskInfo;
    var tgt=info?info.daily_target:0;
    var rate=info?info.rate:0;
    // man-days are what the quantity itself is worth in labour: quantity / daily
    // target. The crew is those man-days spread over the days, rounded up because
    // people come whole -- so the crew rounding never inflates the man-days.
    var mandays = (tgt>0) ? (qty/tgt) : 0;
    var ppd = (mandays>0 && wd>0) ? Math.ceil(mandays/wd) : 0;
    var cost=qty*rate;
    el("o-ppl").textContent = ppd>0?fmt(ppd):"—";
    el("o-ppl-u").textContent = (info?fmt(tgt)+" "+(info.uom||"")+"/day":"crew size");
    el("o-pd").textContent = mandays>0?fmt(mandays,2):"—";
    var mdu=el("o-pd-u");
    if(mdu) mdu.textContent = (mandays>0 && wd>0)
      ? (fmt(qty)+" ÷ "+fmt(tgt)+" = "+fmt(mandays,2)+" over "+fmt(wd)+" day"+(wd>1?"s":""))
      : "quantity ÷ daily target";
    var th=periodHours();
    var hb=el("o-hrs"); if(hb) hb.textContent = th>0?fmt(th):"—";
    var ba=blockArea();
    var ab=el("o-area"); if(ab) ab.textContent = ba>0?(fmt(ba,2)):"—";
    el("o-cost").textContent = cost>0?fmt(cost):"—";
    var needPortion = !!(info && (info.portions||[]).length && !curPortion());
    var ready = ST.farm && nBlocks()>0 && ST.task && qty>0 && wd>0 && !needPortion;
    el("b-draft").disabled=!ready;
    el("b-submit").disabled=!ready;
    var missing=[];
    if(!ST.farm) missing.push("select a "+TX("top_singular","Farm").toLowerCase());
    if(nBlocks()===0) missing.push("tap at least one "+TX("unit_singular","block").toLowerCase());
    // saying "select a task" when there is nothing selectable sends people looking
    // for a control that is empty for a reason -- give them the reason
    if(!ST.task){
      missing.push(ST.blocked ? "no activities are budgeted for these dates — see the note above the period"
                              : "select a task");
    }
    if(needPortion) missing.push("pick whose portion this work belongs to");
    if(qty<=0) missing.push("enter a quantity");
    if(wd<=0) missing.push("set a valid date range");
    var hint=el("f-submit-hint");
    if(hint){
      if(missing.length){ hint.style.display="block"; hint.innerHTML="To submit: "+esc(missing.join(" · ")); }
      else { hint.style.display="none"; hint.innerHTML=""; }
    }
    updateBudgetDraw();
  }

  function loadCompare(){
    var box=el("o-compare");
    if(!(ST.farm && nBlocks()>0 && ST.task)){ return; }
    var firstBlock=pickedList()[0];
    call({action:"compare",farm:ST.farm,block:firstBlock,task:ST.task}).then(function(d){
      if(d.last){
        var L=d.last;
        box.innerHTML="Last approved for "+esc(blockLabel(firstBlock))+" + this task: <b>"+fmt(L.quantity)+"</b> units, <b>"+fmt(L.people_per_day)+"</b> ppl/day, <b>KES "+fmt(L.total_cost)+"</b> ("+esc(L.from_date)+" → "+esc(L.to_date)+").";
      } else {
        box.innerHTML="No prior approved request for this "+esc(TX("unit_singular","block")).toLowerCase()+" + task — this will be the baseline.";
      }
    });
  }

  function doSubmit(submitNow){
    var args={ action:"submit", farm:ST.farm, blocks:pickedList().join(","), task:ST.task,
      quantity:parseFloat(el("f-qty").value)||0,
      from_date:el("f-from").value, to_date:el("f-to").value,
      master_plan:ST.masterPlan||"", portion:ST.portion||"" };
    if(submitNow) args.submit_now=1;
    if(ST.editingPlan) args.plan=ST.editingPlan;
    el("b-draft").disabled=true; el("b-submit").disabled=true;
    call(args).then(function(d){
      if(d.error){ toast("Error: "+d.error); recalc(); return; }
      var nb=(d.blocks||[]).length;
      var verb = d.editing ? (submitNow?"Updated & submitted ":"Draft updated ") : (submitNow?"Submitted ":"Draft saved ");
      toast(verb+d.name+" · "+d.workflow_state+(nb>1?(" ("+nb+" "+TX("unit_plural","blocks").toLowerCase()+")"):""));
      clearEdit();
      el("f-qty").value=""; ST.task=null; ST.taskInfo=null; ST.portion=null; ST.picked={}; el("f-task").value=""; el("f-kpi").textContent=""; renderPortionPick();
      recalc();
      if(submitNow){ }
    // serverMessage() already dug the server's own sentence out of the 417 body.
    // Printing "Failed to save" over it threw away the only thing that said why --
    // "DocType \nKentrout not found", in the case that sent someone looking.
    }).catch(function(e){ toast(e && e.message ? e.message : "Failed to save"); recalc(); });
  }

  function clearEdit(){
    ST.editingPlan=null; ST.editTask=null; ST.editQty=0; ST.editCost=0;
    var b=el("f-editbanner"); if(b){ b.style.display="none"; b.innerHTML=""; }
    var sb=el("b-submit"); if(sb) sb.textContent="Submit for Approval";
    var db=el("b-draft"); if(db) db.textContent="Save Draft";
  }

  function openPlanForEdit(name){
    call({action:"plan_detail", plan:name}).then(function(d){
      var p=d.plan;
      if(!p){ toast("Could not load plan"); return; }
      if(!p.editable){ toast("You can’t edit this plan ("+p.workflow_state+")"); return; }
      showTab("new");
      ST.editingPlan=p.name;
      // its own master plan and dates first: the task list and budget are read for them
      ST.masterPlan=p.master_plan||"";
      el("f-from").value=p.from_date; el("f-to").value=p.to_date;
      // this request already holds budget, so the gauge must draw only the change
      ST.editTask=p.task; ST.editQty=num(p.quantity); ST.editCost=num(p.total_cost);
      var fs=el("f-farm"); fs.value=p.farm; ST.farm=p.farm;
      ST.picked={}; ST.task=null; ST.taskInfo=null;
      el("f-blockgrid").innerHTML="<div class='note'>Loading "+esc(TX("unit_plural","blocks").toLowerCase())+"…</div>";
      var pending=2;
      var done=function(){ pending--; if(pending>0) return;
        (p.blocks||[]).forEach(function(b){ ST.picked[b]=true; });
        syncBlockGrid();
        ST.task=p.task; el("f-task").value=p.task;
        for(var i=0;i<ST.tasks.length;i++){ if(ST.tasks[i].name===p.task){ ST.taskInfo=ST.tasks[i]; break; } }
        if(ST.taskInfo){ el("f-kpi").innerHTML="Standard: <b>"+fmt(ST.taskInfo.daily_target)+" "+esc(ST.taskInfo.uom||"")+"/day</b> @ KES "+fmtRate(ST.taskInfo.rate)+" per "+esc(ST.taskInfo.uom||"unit"); }
        ST.portion=p.portion||null;
        renderPortionPick();
        el("f-qty").value=p.quantity;
        el("f-from").value=p.from_date; el("f-to").value=p.to_date;
        recalc();
        var byline=(p.requested_by && ST.roles && p.requested_by!==ST.roles.user) ? " · requested by "+esc(shortUser(p.requested_by)) : "";
        var b=el("f-editbanner");
        if(b){ b.style.display="block"; b.innerHTML="Editing <b>"+esc(p.name)+"</b> ("+esc(p.workflow_state)+byline+") — changes update this plan; resubmitting sends it back to Pending Approval. <a href='#' id='f-cancel-edit'>Cancel edit</a>";
          var c=document.getElementById("f-cancel-edit"); if(c) c.onclick=function(ev){ ev.preventDefault(); clearEdit(); el("f-qty").value=""; ST.task=null; ST.taskInfo=null; ST.picked={}; el("f-task").value=""; el("f-kpi").textContent=""; syncBlockGrid(); recalc(); toast("Edit cancelled"); }; }
        el("b-submit").textContent = "Update & Submit";
        el("b-draft").textContent = "Update Draft";
      };
      call({action:"blocks",farm:p.farm}).then(function(bd){
        ST.blocks=bd.blocks||[];
        var sel=el("f-block"); sel.innerHTML='<option value="">— add a '+esc(TX("unit_singular","block")).toLowerCase()+' —</option>';
        ST.blocks.forEach(function(b){ var o=document.createElement("option"); o.value=b.name; o.textContent=b.label; sel.appendChild(o); });
        done();
      });
      call({action:"tasks",farm:p.farm}).then(function(td){
        ST.tasks=td.tasks||[];
        var sel=el("f-task"); sel.innerHTML='<option value="">— select task —</option>';
        ST.tasks.forEach(function(t){ var o=document.createElement("option"); o.value=t.name; o.textContent=t.subject; sel.appendChild(o); });
        done();
      });
    }).catch(function(e){ toast("Could not load plan"); });
  }

  function stateTag(s){
    var c="draft", t=s||"Draft";
    if(s==="Approved") c="appr"; else if(s==="Pending Approval") c="pend"; else if(s==="Rejected") c="rej";
    return '<span class="tag '+c+'">'+esc(t)+'</span>';
  }
  function editableState(s){ return s==="Draft" || s==="Rejected" || s==="Pending Approval"; }

  function loadMine(){
    var b=el("mine-body"); b.className="loading"; b.innerHTML="Loading…";
    call({action:"my_requests"}).then(function(d){
      var rows=d.requests||[];
      ST._farmScope = !!d.farm_scope;
      if(!rows.length){ b.className=""; b.innerHTML='<div class="empty">You haven’t raised any requests yet.</div>'; return; }
      var fs=ST._farmScope;
      var sts={}; rows.forEach(function(r){ if(r.workflow_state) sts[r.workflow_state]=1; });
      b.className="";
      b.innerHTML='<div class="note" style="margin-bottom:8px">Click a row to see full details — mandays, hours, and rate breakdown.'+(fs?(' Plans on your '+esc(TX("top_singular","Farm")).toLowerCase()+'(s) raised by others are included — Draft, Rejected and Pending Approval ones can be edited.'):'')+'</div>'
        + fbar(rows,{dates:true,statuses:Object.keys(sts).sort(),ph:"Search ref, "+TX("top_singular","Farm").toLowerCase()+", "+TX("unit_singular","Block").toLowerCase()+", task…"});
      fwire(b, rows, function(r){
        return {farm:r.farm||"", status:r.workflow_state||"", date:isodate(r.from_date),
                hay:((r.name||"")+" "+(r.farm||"")+" "+(r.block_section||"")+" "+(r.task||"")+" "+(r.requested_by||"")).toLowerCase()};
      }, function(body, list){
        if(!list.length){ body.innerHTML='<div class="empty">Nothing matches these filters.</div>'; return; }
        var h='<table><thead><tr><th>Ref</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>'+esc(TX("unit_singular","Block"))+'</th><th>Task</th><th class="n">Qty</th><th class="n">Ppl/Day</th><th class="n">Mandays</th><th class="n">Hours</th><th class="n">Cost (KES)</th><th>Period</th>'+(fs?'<th>By</th>':'')+'<th>Status</th></tr></thead><tbody>';
        var cols=fs?12:11;
        list.forEach(function(r, i){
          h+='<tr class="expandrow" data-i="'+i+'" style="cursor:pointer"><td>'+esc(r.name)+'</td><td>'+esc(r.farm)+'</td><td>'+esc(lbl(r.block_section))+'</td><td>'+esc(taskName(r.task))+'</td><td class="n">'+fmt(r.quantity)+'</td><td class="n">'+fmt(r.people_per_day)+'</td><td class="n m">'+fmt(r.person_days)+'</td><td class="n m">'+fmt(r.total_hours)+'</td><td class="n">'+fmt(r.total_cost)+'</td><td>'+esc(r.from_date)+' → '+esc(r.to_date)+'</td>'+(fs?'<td>'+(r.mine?'<b>me</b>':esc(shortUser(r.requested_by)))+'</td>':'')+'<td>'+stateTag(r.workflow_state)+'</td></tr>';
          h+='<tr class="detailrow" data-d="'+i+'" style="display:none"><td colspan="'+cols+'" style="background:var(--wash);padding:0"><div class="reqdetail" data-panel="'+i+'"></div></td></tr>';
        });
        body.innerHTML=h+'</tbody></table>';
        body.querySelectorAll(".expandrow").forEach(function(tr){
          tr.onclick=function(){
            var i=tr.getAttribute("data-i");
            var dr=body.querySelector('.detailrow[data-d="'+i+'"]');
            var open = dr.style.display!=="none";
            body.querySelectorAll(".detailrow").forEach(function(x){ x.style.display="none"; });
            if(!open){ dr.style.display=""; renderReqDetail(list[i], body.querySelector('.reqdetail[data-panel="'+i+'"]')); }
          };
        });
      });
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load: '+esc(e&&e.message?e.message:e)+'</div>'; });
  }
  function loadRejected(){
    var b=el("rej-body"); if(!b) return; b.className="loading"; b.innerHTML="Loading…";
    call({action:"my_requests"}).then(function(d){
      ST._farmScope = !!d.farm_scope;
      ST._rejRows=(d.requests||[]).filter(function(r){ return r.workflow_state==="Rejected"; });
      renderRej();
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load: '+esc(e&&e.message?e.message:e)+'</div>'; });
  }
  function renderRej(){
    var b=el("rej-body"); if(!b) return;
    var all=ST._rejRows||[];
    if(!all.length){ b.className=""; b.innerHTML='<div class="empty">Nothing rejected — you’re all clear.</div>'; return; }
    var isGm=ST.roles&&ST.roles.is_gm;
    var fs=ST._farmScope;
    var closeLabel=(isGm||(ST.roles&&(ST.roles.fm_farms||[]).length))?"Close plan":"Request close";
    b.className="";
    b.innerHTML='<div class="note" style="margin-bottom:8px">These plans were rejected'+(fs?(' (yours and your '+esc(TX("top_singular","Farm")).toLowerCase()+'’s)'):'')+'. Click a row for full details, <b>Edit &amp; resubmit</b> to adjust and send back — or <b>'+closeLabel+'</b> if the plan should be stopped.</div>'
      + fbar(all,{dates:true,ph:"Search ref, "+TX("top_singular","Farm").toLowerCase()+", "+TX("unit_singular","Block").toLowerCase()+", task…"});
    fwire(b, all, function(r){
      return {farm:r.farm||"", status:"", date:isodate(r.from_date),
              hay:((r.name||"")+" "+(r.farm||"")+" "+(r.block_section||"")+" "+(r.task||"")+" "+(r.requested_by||"")).toLowerCase()};
    }, function(body, rows){
      if(!rows.length){ body.innerHTML='<div class="empty">Nothing matches these filters.</div>'; return; }
      var h='<table><thead><tr><th>Ref</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>'+esc(TX("unit_singular","Block"))+'</th><th>Task</th><th class="n">Qty</th><th class="n">Ppl/Day</th><th class="n">Cost (KES)</th><th>Period</th>'+(fs?'<th>By</th>':'')+'<th>Status</th><th></th></tr></thead><tbody>';
      var cols=fs?11:10;
      rows.forEach(function(r, i){
        h+='<tr class="expandrow" data-i="'+i+'" style="cursor:pointer"><td>'+esc(r.name)+'</td><td>'+esc(r.farm)+'</td><td>'+esc(lbl(r.block_section))+'</td><td>'+esc(taskName(r.task))+'</td><td class="n">'+fmt(r.quantity)+'</td><td class="n">'+fmt(r.people_per_day)+'</td><td class="n">'+fmt(r.total_cost)+'</td><td>'+esc(r.from_date)+' → '+esc(r.to_date)+'</td>'+(fs?'<td>'+(r.mine?'<b>me</b>':esc(shortUser(r.requested_by)))+'</td>':'')+'<td>'+stateTag(r.workflow_state)+'</td>'+
          '<td><div class="btns"><button class="btn solid" data-edit="'+esc(r.name)+'">Edit &amp; resubmit</button><button class="btn" data-close="'+esc(r.name)+'">'+closeLabel+'</button></div></td></tr>';
        h+='<tr class="detailrow" data-d="'+i+'" style="display:none"><td colspan="'+cols+'" style="background:var(--wash);padding:0"><div class="reqdetail" data-panel="'+i+'"></div></td></tr>';
      });
      body.innerHTML=h+'</tbody></table>';
      wireReqExpand(body, rows);
      body.querySelectorAll("[data-edit]").forEach(function(btn){ btn.onclick=function(){ openPlanForEdit(btn.getAttribute("data-edit")); }; });
      body.querySelectorAll("[data-close]").forEach(function(btn){ btn.onclick=function(){ openCloseDialog(btn.getAttribute("data-close"), loadRejected); }; });
    });
  }
  function renderReqDetail(r, box){
    if(!box) return;
    var uom=r.uom||"";
    var kpi=function(k,v){ return '<div style="min-width:110px"><div style="font-size:9px;letter-spacing:.08em;text-transform:uppercase;color:var(--mute);font-weight:600">'+k+'</div><div style="font-size:16px;font-weight:700;margin-top:2px">'+v+'</div></div>'; };
    box.innerHTML=
      '<div style="padding:14px;display:flex;flex-wrap:wrap;gap:20px">'+
        kpi("Target", fmt(r.quantity)+' '+esc(uom))+
        kpi("People/Day", fmt(r.people_per_day))+
        kpi("Mandays", fmt(r.person_days))+
        kpi("Total Hours", fmt(r.total_hours)+' h')+
        kpi("Working Days", fmt(r.working_days))+
        kpi("Rate", 'KES '+fmtRate(r.rate)+' / '+esc(uom||"unit"))+
        kpi("Daily Target", fmt(r.daily_target)+' '+esc(uom))+
        kpi("Total Cost", 'KES '+fmt(r.total_cost))+
      '</div>'+
      '<div style="padding:0 14px 12px;font-size:11px;color:var(--mute)">'+
        (r.requested_by?'Requested by <b>'+esc(shortUser(r.requested_by))+'</b> · ':'')+
        'Hours model: Mon–Fri 8h · Sat 6h · Sun 8h across '+esc(r.from_date)+' → '+esc(r.to_date)+'. Open in ERP: <a href="/app/work-management-planner/'+encodeURIComponent(r.name)+'" target="_blank">'+esc(r.name)+'</a></div>'+
      (editableState(r.workflow_state) ? '<div style="padding:0 14px 14px"><button class="btn solid" data-edit="'+esc(r.name)+'">Edit this plan</button></div>' : '');
    var eb=box.querySelector('[data-edit]');
    if(eb){ eb.onclick=function(ev){ ev.stopPropagation(); openPlanForEdit(eb.getAttribute("data-edit")); }; }
  }

  function wireReqExpand(body, list){
    body.querySelectorAll(".expandrow").forEach(function(tr){
      tr.onclick=function(ev){
        var t=ev.target;
        while(t && t!==tr){ if(t.tagName==="BUTTON"||t.tagName==="A"||t.tagName==="INPUT"||t.tagName==="SELECT") return; t=t.parentNode; }
        var i=tr.getAttribute("data-i");
        var dr=body.querySelector('.detailrow[data-d="'+i+'"]');
        var open=dr && dr.style.display!=="none";
        body.querySelectorAll(".detailrow").forEach(function(x){ x.style.display="none"; });
        if(!open && dr){ dr.style.display=""; renderReqDetail(list[i], body.querySelector('.reqdetail[data-panel="'+i+'"]')); }
      };
    });
  }
  function loadAppr(){
    var b=el("appr-body"); b.className="loading"; b.innerHTML="Loading…";
    call({action:"pending"}).then(function(d){
      ST._apprRows=d.pending||[];
      renderAppr();
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load: '+esc(e&&e.message?e.message:e)+'</div>'; });
  }
  // What the master plan has left once this request is counted. A request awaiting
  // approval already holds its budget -- rejecting it hands the budget back -- so
  // these figures are what approving leaves behind, not what is free before it.
  function apprBudget(r){
    if(!r.budget_plan)
      return '<span class="gg-alt" style="font-size:10.5px">No approved master plan covers these dates</span>';
    if(r.budget_qty==null)
      return '<span class="gg-alt" style="font-size:10.5px">'+esc(taskName(r.task))+' is not budgeted in '+
             esc(r.budget_plan)+'</span>';
    return gauge({size:"sm", cap:true, uom:r.budget_uom,
                  qty_total:r.budget_qty, qty_left:r.budget_remaining_qty,
                  cost_total:r.budget_cost, cost_left:r.budget_remaining_cost});
  }

  function renderAppr(){
    var b=el("appr-body"); if(!b) return;
    var all=ST._apprRows||[];
    if(!all.length){ b.className=""; b.innerHTML='<div class="empty">Nothing awaiting approval.</div>'; return; }
    b.className="";
    b.innerHTML='<div class="note" style="margin-bottom:8px">Click a row for full details. Approve, reject — or <b>Edit</b> to adjust the plan yourself; edits send it back through Pending Approval.</div>'
      + fbar(all,{dates:true,ph:"Search ref, "+TX("top_singular","Farm").toLowerCase()+", "+TX("unit_singular","Block").toLowerCase()+", task, requested by…"});
    fwire(b, all, function(r){
      return {farm:r.farm||"", status:"", date:isodate(r.from_date),
              hay:((r.name||"")+" "+(r.farm||"")+" "+(r.block_section||"")+" "+(r.task||"")+" "+(r.requested_by||"")).toLowerCase()};
    }, function(body, rows){
      if(!rows.length){ body.innerHTML='<div class="empty">Nothing matches these filters.</div>'; return; }
      var h='<table><thead><tr><th>Ref</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>'+esc(TX("unit_singular","Block"))+'</th><th>Task</th><th class="n">Qty</th><th class="n">Ppl/Day</th><th class="n">Mandays</th><th class="n">Hours</th><th class="n">Cost (KES)</th><th>Budget after this</th><th>Period</th><th>By</th><th>Action</th></tr></thead><tbody>';
      rows.forEach(function(r, i){
        h+='<tr class="expandrow" data-i="'+i+'" style="cursor:pointer"><td>'+esc(r.name)+'</td><td>'+esc(r.farm)+'</td><td>'+esc(lbl(r.block_section))+'</td><td>'+esc(taskName(r.task))+'</td><td class="n">'+fmt(r.quantity)+'</td><td class="n">'+fmt(r.people_per_day)+'</td><td class="n m">'+fmt(r.person_days)+'</td><td class="n m">'+fmt(r.total_hours)+'</td><td class="n">'+fmt(r.total_cost)+'</td><td style="min-width:150px">'+apprBudget(r)+'</td><td>'+esc(r.from_date)+' → '+esc(r.to_date)+'</td><td>'+esc(shortUser(r.requested_by))+'</td><td><div class="ib"><button class="btn solid" data-app="'+esc(r.name)+'">Approve</button><button class="btn" data-editp="'+esc(r.name)+'">Edit</button><button class="btn" data-rej="'+esc(r.name)+'">Reject</button></div></td></tr>';
        h+='<tr class="detailrow" data-d="'+i+'" style="display:none"><td colspan="13" style="background:var(--wash);padding:0"><div class="reqdetail" data-panel="'+i+'"></div></td></tr>';
      });
      body.innerHTML=h+'</tbody></table>';
      wireReqExpand(body, rows);
      body.querySelectorAll("[data-app]").forEach(function(btn){ btn.onclick=function(){ act("approve", btn.getAttribute("data-app")); }; });
      body.querySelectorAll("[data-editp]").forEach(function(btn){ btn.onclick=function(){ openPlanForEdit(btn.getAttribute("data-editp")); }; });
      body.querySelectorAll("[data-rej]").forEach(function(btn){ btn.onclick=function(){ act("reject", btn.getAttribute("data-rej")); }; });
    });
  }
  function act(which,name){
    call({action:which,name:name}).then(function(d){
      if(d.error){ toast("Error: "+d.error); return; }
      toast(name+" → "+d.workflow_state);
      loadAppr();
    }).catch(function(e){ toast(e && e.message ? e.message : "Action failed"); });
  }


  // ── one plan, end to end ────────────────────────────────────────────────
  // The weekly board could only show a plan's own row, so there was no way to
  // answer "who approved this, and who actually worked it". Clicking a plan
  // opens its full trail: approval chain, crews, the people on them, what they
  // recorded and what it cost.
  function ensurePlanModal(){
    if(el("wp-tr-overlay")) return;
    var d=document.createElement("div");
    d.id="wp-tr-overlay";
    d.style.cssText="display:none;position:fixed;inset:0;background:rgba(20,18,12,.42);z-index:900;padding:4vh 4vw;overflow:auto";
    d.innerHTML='<div style="max-width:960px;margin:0 auto;background:#fff;border-radius:16px;'+
      'box-shadow:0 40px 80px -30px rgba(10,10,10,.45);padding:20px 24px">'+
      '<div style="display:flex;align-items:flex-start;gap:12px">'+
        '<div style="flex:1"><div id="wp-tr-title" style="font-size:17px;font-weight:700"></div>'+
        '<div id="wp-tr-sub" style="font-size:11px;color:var(--mute);margin-top:2px"></div></div>'+
        '<button type="button" class="btn sm" id="wp-tr-close">Close</button></div>'+
      '<div id="wp-tr-body" style="margin-top:14px"></div></div>';
    document.body.appendChild(d);
    el("wp-tr-close").onclick=function(){ d.style.display="none"; };
    d.onclick=function(ev){ if(ev.target===d) d.style.display="none"; };
    document.addEventListener("keydown", function(ev){
      if(ev.key==="Escape" && d.style.display==="block") d.style.display="none";
    });
  }
  function trTile(k,v,u,color){
    return '<div style="border:1px solid var(--line);border-radius:10px;padding:8px 12px;background:var(--wash)">'+
      '<div style="font-size:9px;letter-spacing:.08em;text-transform:uppercase;color:var(--mute);font-weight:600">'+k+'</div>'+
      '<div style="font-size:16px;font-weight:700;font-variant-numeric:tabular-nums'+(color?(';color:'+color):'')+'">'+v+'</div>'+
      (u?'<div style="font-size:9.5px;color:var(--mute)">'+u+'</div>':'')+'</div>';
  }
  function trWho(x){ return x ? esc(String(x).split("@")[0]) : '<span style="color:var(--mute)">not yet</span>'; }
  function openPlanTrace(name){
    ensurePlanModal();
    el("wp-tr-overlay").style.display="block";
    el("wp-tr-title").textContent=name;
    el("wp-tr-sub").textContent="Loading…";
    el("wp-tr-body").innerHTML='<div class="empty">Following the plan through…</div>';
    call({ action:"plan_trace", plan:name }).then(function(d){
      if(d.error){ el("wp-tr-body").innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      var p=d.plan||{}, dv=d.delivery||{};
      el("wp-tr-title").textContent=p.task||name;
      el("wp-tr-sub").textContent=name+" · "+(p.farm||"")+" · "+p.from_date+" → "+p.to_date+" · "+(p.workflow_state||"");
      var h='<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px">';
      h+=trTile("Target", fmt(dv.target)+" "+esc(p.uom||""), "planned quantity");
      h+=trTile("Delivered", fmt(dv.actual)+" "+esc(p.uom||""),
                fmt(dv.achieved_pct,0)+"% of target",
                dv.achieved_pct>=90?"#0a7a43":(dv.achieved_pct>=60?"#a06000":"#b91c1c"));
      h+=trTile("Planned", "KES "+fmt(dv.planned,0), "rate × target");
      h+=trTile("Spent", "KES "+fmt(dv.spent,0), fmt(dv.of_planned_pct,0)+"% of planned");
      h+=trTile("Crew", fmt(dv.crew_assigned)+" / "+fmt(dv.crew_planned), "assigned vs asked for",
                dv.crew_assigned<dv.crew_planned?"#a06000":"var(--ink)");
      h+=trTile("Paid workers", fmt(dv.workers_paid), "people who recorded work");
      h+='</div>';

      h+='<div class="sech" style="margin-top:16px">Approval chain</div>';
      h+='<table><thead><tr><th>Step</th><th>Who</th><th>When</th></tr></thead><tbody>';
      (d.chain||[]).forEach(function(c){
        h+='<tr><td>'+esc(c.step)+'</td><td>'+trWho(c.who)+'</td>'+
           '<td class="m" style="font-size:10px">'+esc(c.when||"")+'</td></tr>';
        if(c.note) h+='<tr><td colspan="3" style="font-size:10px;color:var(--mute)">“'+esc(c.note)+'”</td></tr>';
      });
      h+='</tbody></table>';

      var asg=d.assignments||[];
      h+='<div class="sech" style="margin-top:16px">Crews raised from this plan · '+fmt(asg.length)+'</div>';
      if(!asg.length){ h+='<div class="empty">No crew has been assigned to this plan yet.</div>'; }
      else{
        h+='<table><thead><tr><th>Assignment</th><th>Period</th><th class="n">Asked</th><th class="n">Assigned</th>'+
           '<th>Assigned by</th><th>Approved by</th><th>State</th></tr></thead><tbody>';
        asg.forEach(function(a){
          h+='<tr><td class="m" style="font-size:10px">'+esc(a.name)+'</td>'+
             '<td class="m" style="font-size:10px">'+esc(a.from_date)+' → '+esc(a.to_date)+'</td>'+
             '<td class="n m">'+fmt(a.planned_people)+'</td><td class="n m">'+fmt(a.assigned_count)+'</td>'+
             '<td style="font-size:10px">'+trWho(a.assigned_by)+'</td>'+
             '<td style="font-size:10px">'+trWho(a.approved_by)+'</td>'+
             '<td style="font-size:10px">'+esc(a.workflow_state||"")+'</td></tr>';
        });
        h+='</tbody></table>';
      }

      var acts=d.actuals||[];
      h+='<div class="sech" style="margin-top:16px">Work recorded · '+fmt(acts.length)+' document'+(acts.length===1?'':'s')+'</div>';
      if(!acts.length){ h+='<div class="empty">Nothing recorded against this plan yet.</div>'; }
      else{
        h+='<table><thead><tr><th>Document</th><th>Entered</th><th>Entered by</th><th>HR</th><th>GM</th>'+
           '<th class="n">Qty</th><th class="n">Pay KES</th><th>State</th></tr></thead><tbody>';
        acts.forEach(function(a){
          h+='<tr><td class="m" style="font-size:10px">'+esc(a.name)+'</td>'+
             '<td class="m" style="font-size:10px">'+esc(String(a.entry_date||"").slice(0,10))+'</td>'+
             '<td style="font-size:10px">'+trWho(a.entered_by)+'</td>'+
             '<td style="font-size:10px">'+trWho(a.hr_approved_by)+'</td>'+
             '<td style="font-size:10px">'+trWho(a.gm_approved_by)+'</td>'+
             '<td class="n m">'+fmt(a.total_actual_qty)+'</td>'+
             '<td class="n m">'+fmt(a.total_payment,2)+'</td>'+
             '<td style="font-size:10px">'+esc(a.workflow_state||"")+'</td></tr>';
        });
        h+='</tbody></table>';
      }

      var wk=d.workers||[], crew=d.crew||[];
      h+='<div class="sech" style="margin-top:16px">People · '+fmt(crew.length)+' assigned, '+fmt(wk.length)+' recorded work</div>';
      if(!crew.length && !wk.length){ h+='<div class="empty">Nobody has been put on this plan yet.</div>'; }
      else{
        var earned={};
        wk.forEach(function(w){ earned[w.employee]=w; });
        h+='<div style="max-height:260px;overflow:auto"><table><thead><tr><th>Worker</th><th>ID</th><th>On crew</th>'+
           '<th class="n">Days</th><th class="n">Qty</th><th class="n">Earned KES</th><th>Paid</th></tr></thead><tbody>';
        var seen={};
        crew.forEach(function(c){
          seen[c.employee]=1;
          var e=earned[c.employee];
          h+='<tr><td>'+esc(c.employee_name||c.employee)+'</td><td class="m" style="font-size:10px">'+esc(c.employee)+'</td>'+
             '<td style="font-size:10px">'+esc(c.status||"Active")+(c.left_date?(' · left '+esc(c.left_date)):'')+'</td>'+
             '<td class="n m">'+(e?fmt(e.days):'—')+'</td><td class="n m">'+(e?fmt(e.qty):'—')+'</td>'+
             '<td class="n m">'+(e?fmt(e.amount,2):'—')+'</td>'+
             '<td style="font-size:10px">'+(e?(e.paid?'paid':'unpaid'):'<span style="color:var(--mute)">no work</span>')+'</td></tr>';
        });
        wk.forEach(function(w){
          if(seen[w.employee]) return;
          h+='<tr><td>'+esc(w.employee_name||w.employee)+'</td><td class="m" style="font-size:10px">'+esc(w.employee)+'</td>'+
             '<td style="font-size:10px;color:var(--warn)">not on the crew</td>'+
             '<td class="n m">'+fmt(w.days)+'</td><td class="n m">'+fmt(w.qty)+'</td>'+
             '<td class="n m">'+fmt(w.amount,2)+'</td>'+
             '<td style="font-size:10px">'+(w.paid?'paid':'unpaid')+'</td></tr>';
        });
        h+='</tbody></table></div>';
      }
      el("wp-tr-body").innerHTML=h;
    }).catch(function(e){
      el("wp-tr-body").innerHTML='<div class="empty">Could not follow the plan: '+esc(e.message)+'</div>';
    });
  }

  // TEAM LEADERS TAB. Each farm's list of team leaders: the only people a master
  // plan activity on that farm can be given. Kept by the farm's manager and the GM.
  // Taking someone off keeps the record, so plans already naming them keep the name.
  var TL = { farm:"" };
  function loadTeamLeaders(){
    var box=el("tl-body"), fs=el("tl-farm");
    if(!box || !fs) return;
    if(!fs.options.length){
      box.innerHTML='<div class="loading">Loading…</div>';
      call({action:"tl_list"}, "wm_masterplan").then(function(d){
        if(d.error){ box.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
        var farms=d.manage_farms||[];
        fs.innerHTML='<option value="">— select '+esc(TX("top_singular","Farm")).toLowerCase()+' —</option>';
        farms.forEach(function(f){ var o=document.createElement("option"); o.value=f; o.textContent=f; fs.appendChild(o); });
        if(farms.length===1) fs.value=farms[0];
        fs.onchange=function(){ TL.farm=this.value; renderTeamLeaders(); };
        TL.farm=fs.value;
        renderTeamLeaders();
      }).catch(function(e){ box.innerHTML='<div class="empty">Could not load: '+esc(e&&e.message||"")+'</div>'; });
      return;
    }
    renderTeamLeaders();
  }
  function renderTeamLeaders(){
    var box=el("tl-body");
    box.className="";
    if(!TL.farm){ box.innerHTML='<div class="empty">Pick a '+esc(TX("top_singular","Farm")).toLowerCase()+' to see its team leaders.</div>'; return; }
    box.innerHTML='<div class="loading">Loading…</div>';
    var farm=TL.farm;
    call({action:"tl_list", farm:farm}, "wm_masterplan").then(function(d){
      if(TL.farm!==farm) return;
      if(d.error){ box.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      var rows=d.leaders||[], cands=d.candidates||[];
      var act=rows.filter(function(r){ return r.active; });
      var h='<div class="note" style="margin-bottom:10px">Only the people listed here as <b>active</b> can be picked as team leader '+
            '(or stand-in) on '+esc(farm)+'’s master plans. A person can lead on one '+esc(TX("top_singular","Farm")).toLowerCase()+' only.</div>';
      if(d.can_manage){
        h+='<div class="tl-add"><div style="flex:1;min-width:220px"><label class="fl" for="tl-pick">Add a team leader</label>'+
           '<select id="tl-pick"><option value="">— pick someone working on '+esc(farm)+' —</option>';
        cands.forEach(function(c){
          h+='<option value="'+esc(c.user)+'"'+(c.elsewhere?' disabled':'')+'>'+esc(c.full_name||c.user)+
             (c.designation?' · '+esc(c.designation):'')+(c.has_login?'':' · no login')+(c.elsewhere?' — already leads on '+esc(c.elsewhere):'')+'</option>';
        });
        h+='</select></div><button type="button" class="btn solid" id="tl-addbtn">Add</button></div>';
        if(!cands.length) h+='<div class="hint" style="margin:-4px 0 10px">Everyone working on '+esc(farm)+' is already on the list.</div>';
      }
      h+='<div class="mpf-tablewrap"><table><thead><tr><th>Team leader</th><th>Login / employee</th><th>Status</th><th>Added</th><th>Last change</th>'+
         (d.can_manage?'<th></th>':'')+'</tr></thead><tbody>';
      if(!rows.length){
        h+='<tr><td colspan="6" class="hint">No team leaders yet. Master plans on '+esc(farm)+' cannot be saved until at least one is added.</td></tr>';
      }
      rows.forEach(function(r){
        var st = !r.enabled ? '<span class="mp-notl">'+(r.has_login?'Login disabled':'No longer employed')+'</span>'
               : (r.active ? '<span class="mps approved">Active</span>' : '<span class="mps draft">Removed</span>');
        h+='<tr><td><b>'+esc(r.full_name||r.user)+'</b></td><td class="m" style="font-size:11px">'+esc(r.user)+(r.has_login?'':' <span class="hint">(no login)</span>')+'</td><td>'+st+'</td>'+
           '<td style="font-size:11px">'+esc(String(r.added_on||"").slice(0,10))+(r.added_by?' · '+esc(String(r.added_by).split("@")[0]):'')+'</td>'+
           '<td style="font-size:11px">'+esc(String(r.changed_on||"").slice(0,10))+(r.changed_by?' · '+esc(String(r.changed_by).split("@")[0]):'')+'</td>'+
           (d.can_manage ? '<td>'+(r.active
              ? '<button type="button" class="btn sm tl-set" data-u="'+esc(r.user)+'" data-a="0">Remove</button>'
              : (r.enabled ? '<button type="button" class="btn sm tl-set" data-u="'+esc(r.user)+'" data-a="1">Restore</button>' : ''))+'</td>' : '')+
           '</tr>';
      });
      h+='</tbody></table></div>';
      h+='<div class="hint" style="margin-top:8px">'+fmt(act.length)+' active team leader'+(act.length===1?'':'s')+' on '+esc(farm)+'.</div>';
      box.innerHTML=h;
      function setTL(user, active, btn){
        if(btn) btn.disabled=true;
        call({action:"tl_save", farm:farm, user:user, active:active}, "wm_masterplan").then(function(r){
          if(r.error){ toast(r.error); if(btn) btn.disabled=false; return; }
          toast(active ? "Added as team leader on "+farm
                       : ("Removed from "+farm+"’s list"+(r.still_named?(" — still named on "+r.still_named+
                          " activit"+(r.still_named===1?"y":"ies")+" in current plans; change them there"):"")));
          renderTeamLeaders();
        }).catch(function(e){ toast("Could not save: "+(e&&e.message||"")); if(btn) btn.disabled=false; });
      }
      var addBtn=el("tl-addbtn");
      if(addBtn) addBtn.onclick=function(){
        var u=el("tl-pick").value;
        if(!u){ toast("Pick someone to add"); return; }
        setTL(u, 1, addBtn);
      };
      box.querySelectorAll(".tl-set").forEach(function(b){
        b.onclick=function(){
          var a=parseInt(b.getAttribute("data-a"),10);
          if(!a && !window.confirm("Take "+b.getAttribute("data-u")+" off "+farm+"’s team leader list? Plans that already name them keep the name.")) return;
          setTL(b.getAttribute("data-u"), a, b);
        };
      });
    }).catch(function(e){ box.innerHTML='<div class="empty">Could not load: '+esc(e&&e.message||"")+'</div>'; });
  }

  function loadRates(){
    var sel=el("rt-task");
    if(sel && !sel.options.length){
      sel.innerHTML='<option value="">— select task —</option>';
      (ST.rateTasks||[]).forEach(function(t){
        var o=document.createElement("option"); o.value=t.name; o.textContent=t.subject; sel.appendChild(o);
      });
      sel.onchange=function(){ RT.task=this.value; renderRates(); };
      var f=el("rt-find");
      if(f) f.oninput=function(){
        var q=(this.value||"").toLowerCase();
        sel.innerHTML='<option value="">— select task —</option>';
        (ST.rateTasks||[]).forEach(function(t){
          if(q && (t.subject||"").toLowerCase().indexOf(q)<0 && t.name!==RT.task) return;
          var o=document.createElement("option"); o.value=t.name; o.textContent=t.subject;
          if(t.name===RT.task) o.selected=true;
          sel.appendChild(o);
        });
      };
    }
    renderRates();
  }

  var RT = { task:null, mode:null, preview:null };

  function renderRates(){
    var box=el("rt-body");
    if(!RT.task){ box.innerHTML='<div class="empty">Pick a task to see its rate history.</div>'; return; }
    box.innerHTML='<div class="loading">Loading…</div>';
    call({action:"periods", task:RT.task}, "wm_rates").then(function(d){
      var ps=d.periods||[], tm=d.task_master||{};
      var h='<div class="rt-cur"><b>'+esc(taskName(RT.task))+'</b> — now '+fmt(tm.custom_rate,6)+
            ' per '+esc(tm.custom_uom||"—")+', target '+fmt(tm.custom_daily_target)+'/day</div>';
      h+='<div class="rt-acts">'+
         '<button type="button" class="btn sm solid" id="rt-new">New rate from a date</button>'+
         '<button type="button" class="btn sm" id="rt-fix">Correct a period</button>'+
         '<button type="button" class="btn sm" id="rt-unit">Change the unit</button></div>';
      h+='<div id="rt-panel"></div>';
      h+='<div class="mpf-tablewrap"><table><thead><tr><th>Period</th><th>From</th><th>To</th>'+
         '<th class="n">Rate</th><th>Unit</th><th class="n">Target</th><th>Source</th></tr></thead><tbody>';
      ps.forEach(function(p){
        h+='<tr><td class="m" style="font-size:10px">'+esc(p.name)+'</td>'+
           '<td class="m">'+esc(p.valid_from)+'</td><td class="m">'+esc(p.valid_to||"open")+'</td>'+
           '<td class="n m">'+fmt(p.rate,6)+'</td><td>'+esc(p.uom||"")+'</td>'+
           '<td class="n m">'+fmt(p.daily_target)+'</td>'+
           '<td style="font-size:10px;color:var(--mute)">'+esc(p.source||"")+'</td></tr>';
      });
      box.innerHTML=h+'</tbody></table></div>';
      RT.periods=ps;
      el("rt-new").onclick=function(){ ratePanel("new"); };
      el("rt-fix").onclick=function(){ ratePanel("fix"); };
      el("rt-unit").onclick=function(){ ratePanel("unit"); };
    }).catch(function(e){
      box.innerHTML='<div class="empty">Could not load the rate history: '+
        esc(e&&e.message?e.message:e)+'</div>';
    });
  }

  function ratePanel(mode){
    var p=el("rt-panel"); RT.mode=mode; RT.preview=null;
    if(mode==="new"){
      p.innerHTML='<div class="rt-form"><div class="row">'+
        '<div><label class="fl">New rate</label><input type="number" step="any" id="rt-r"></div>'+
        '<div><label class="fl">Effective from</label><input type="date" id="rt-d"></div>'+
        '<button type="button" class="btn solid" id="rt-go">Create the period</button></div>'+
        '<div class="note">The rate in force is closed the day before. Nothing already priced changes.</div></div>';
      el("rt-go").onclick=function(){
        this.disabled=true;
        var btn=this;
        call({action:"new_rate", task:RT.task, rate:el("rt-r").value,
              effective_from:el("rt-d").value}, "wm_rates").then(function(d){
          if(d.error){ toast(d.error); btn.disabled=false; return; }
          toast("Created "+d.created); renderRates();
        }).catch(function(e){
          toast("Could not create the period: "+(e&&e.message?e.message:e));
          btn.disabled=false;
        });
      };
    } else if(mode==="fix"){
      var opts=(RT.periods||[]).map(function(x){
        return '<option value="'+esc(x.name)+'">'+esc(x.valid_from)+' → '+esc(x.valid_to||"open")+
               ' · '+fmt(x.rate,6)+'</option>'; }).join("");
      p.innerHTML='<div class="rt-form"><div class="row">'+
        '<div><label class="fl">Period to correct</label><select id="rt-p">'+opts+'</select></div>'+
        '<div><label class="fl">Corrected rate</label><input type="number" step="any" id="rt-r"></div>'+
        '<button type="button" class="btn" id="rt-go">Show what this changes</button></div>'+
        '<div class="note">The rate was wrong. Everything priced from this period is re-priced — after you approve the list.</div></div>';
      el("rt-go").onclick=function(){
        call({action:"correct_preview", period:el("rt-p").value, rate:el("rt-r").value},
             "wm_rates").then(function(d){
          if(d.error){ toast(d.error); return; }
          RT.preview=d; renderImpact(d);
        });
      };
    } else {
      p.innerHTML='<div class="rt-form"><div class="row">'+
        '<div><label class="fl">New unit</label><input type="text" id="rt-u" placeholder="Hour"></div>'+
        '<div><label class="fl">Daily target</label><input type="number" step="any" id="rt-t"></div>'+
        '<div><label class="fl">Quantity factor (optional)</label><input type="number" step="any" id="rt-f" placeholder="e.g. 8"></div>'+
        '<button type="button" class="btn" id="rt-go">Show what this affects</button></div>'+
        '<div class="note">A quantity in the old unit does not mean the same in the new one. Draft plans are converted only if you give a factor; everything else has to be re-entered.</div></div>';
      el("rt-go").onclick=function(){
        call({action:"unit_change_preview", task:RT.task, uom:el("rt-u").value,
              daily_target:el("rt-t").value}, "wm_rates").then(function(d){
          if(d.error){ toast(d.error); return; }
          var a=d.affected||{};
          dropImpact();
          el("rt-panel").insertAdjacentHTML("beforeend",
            '<div class="rt-impact"><h4>What is priced in '+esc(d.old_uom||"the old unit")+'</h4>'+
            '<div>Master plan lines: <b>'+fmt(a.master_plan_lines)+'</b> · Planner requests: <b>'+
            fmt(a.planners)+'</b> · Actuals documents: <b>'+fmt(a.actuals)+'</b></div>'+
            '<div class="note" style="margin-top:8px">New rate would be <b>'+fmt(d.derived_rate,6)+
            '</b> per '+esc(d.new_uom)+' (daily basis '+fmt(d.daily_basis,2)+' ÷ '+fmt(d.new_target)+').</div>'+
            '<button type="button" class="btn solid" id="rt-uapply" style="margin-top:10px">Apply the unit change</button></div>');
          el("rt-uapply").onclick=function(){
            this.disabled=true;
            var btn=this;
            call({action:"unit_change_apply", task:RT.task, uom:el("rt-u").value,
                  daily_target:el("rt-t").value, factor:el("rt-f").value||0}, "wm_rates")
              .then(function(r){
                if(r.error){ toast(r.error); btn.disabled=false; return; }
                toast("New period "+r.created+" · "+fmt(r.converted)+" draft lines converted");
                renderRates();
              }).catch(function(e){
                toast("Could not apply the unit change: "+(e&&e.message?e.message:e));
                btn.disabled=false;
              });
          };
        });
      };
    }
  }

  // one preview at a time: a second one left the first on the page, and Apply then
  // read whichever tick boxes and button came first
  function dropImpact(){
    document.querySelectorAll("#rt-panel .rt-impact").forEach(function(x){ x.parentNode.removeChild(x); });
  }
  function renderImpact(d){
    dropImpact();
    var h='<div class="rt-impact"><h4>Correcting '+esc(taskName(d.task))+' · '+fmt(d.old_rate,6)+' → '+
          fmt(d.new_rate,6)+' for '+esc(d.valid_from)+' → '+esc(d.valid_to||"open")+'</h4>';
    if((d.master_plans||[]).length){
      h+='<div style="margin:8px 0 4px"><label><input type="checkbox" id="rt-allmp" checked> '+
         'Master plan lines ('+fmt(d.master_plans.length)+')</label></div>'+
         '<div class="mpf-tablewrap"><table><thead><tr><th></th><th>Plan</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Status</th>'+
         '<th class="n">Qty</th><th class="n">Now</th><th class="n">Becomes</th></tr></thead><tbody>';
      d.master_plans.forEach(function(m){
        h+='<tr><td><input type="checkbox" class="rt-mp" data-r="'+esc(m.row)+'" checked></td>'+
           '<td class="m" style="font-size:10px">'+esc(m.plan)+'</td><td>'+esc(m.farm||"")+'</td>'+
           '<td style="font-size:10px">'+esc(m.state)+'</td><td class="n m">'+fmt(m.qty)+'</td>'+
           '<td class="n m">'+fmt(m.old_cost,2)+'</td><td class="n m">'+fmt(m.new_cost,2)+'</td></tr>';
      });
      h+='</tbody></table></div>';
    }
    h+='<div style="margin-top:10px"><label><input type="checkbox" id="rt-pl" checked> Planner requests — '+
       fmt(d.planners.rows)+' rows, '+fmt(d.planners.old_total,2)+' → '+fmt(d.planners.new_total,2)+'</label></div>'+
       '<div><label><input type="checkbox" id="rt-ac" checked> Actuals — '+
       fmt(d.actuals.rows)+' rows, '+fmt(d.actuals.old_total,2)+' → '+fmt(d.actuals.new_total,2)+'</label></div>';
    if(d.skipped_uom_mismatch){
      h+='<div class="rt-locked"><b>'+fmt(d.skipped_uom_mismatch)+' rows are recorded in a different unit '+
         'from this period\'s '+esc(d.uom||"unit")+' and will not be re-priced.</b> A quantity in one unit '+
         'cannot be priced from a rate in another — those rows have to be re-entered.</div>';
    }
    if(d.locked && d.locked.rows){
      h+='<div class="rt-locked"><b>'+fmt(d.locked.rows)+' rows totalling '+fmt(d.locked.total,2)+
         ' are already paid and will not be changed.</b> Money that has gone to accounts does not move '+
         'because a rate was corrected afterwards.</div>';
    }
    h+='<button type="button" class="btn solid" id="rt-apply" style="margin-top:12px">Apply this correction</button>'+
       '<span class="hint" style="margin-left:10px">Recorded as a run you can reverse in one step.</span></div>';
    el("rt-panel").insertAdjacentHTML("beforeend", h);
    var all=el("rt-allmp");
    if(all) all.onchange=function(){
      var on=this.checked;
      document.querySelectorAll(".rt-mp").forEach(function(c){ c.checked=on; });
    };
    el("rt-apply").onclick=function(){
      var rows=[];
      document.querySelectorAll(".rt-mp").forEach(function(c){ if(c.checked) rows.push(c.getAttribute("data-r")); });
      this.disabled=true;
      var btn=this;
      call({action:"correct_apply", period:d.period, rate:d.new_rate,
            expect_old_rate:d.old_rate,
            plan_rows:JSON.stringify(rows), do_planners:el("rt-pl").checked?1:0,
            do_actuals:el("rt-ac").checked?1:0}, "wm_rates").then(function(r){
        if(r.error){ toast(r.error); btn.disabled=false; return; }
        var msg=r.changed+" rows re-priced · run "+r.run+" · delta "+fmt(r.delta,2);
        if(r.skipped_plan_rows){ msg += " · "+fmt(r.skipped_plan_rows)+" rows skipped (no longer eligible)"; }
        if(r.skipped_uom_mismatch){ msg += " · "+fmt(r.skipped_uom_mismatch)+" left alone (unit no longer matches)"; }
        toast(msg);
        renderRates();
      }).catch(function(e){
        toast("Could not apply the correction: "+(e&&e.message?e.message:e));
        btn.disabled=false;
      });
    };
  }

  function boot(){
    // task_names joins the two the screen already makes rather than racing them.
    // It used to be fired alongside and never waited for, so whether a row read
    // its task's name or its docname came down to which of the two independent
    // answers landed first -- undefined, and free to differ between one site and
    // the next. Caught, so a failure resolves and the planner still opens;
    // taskName() falls back to the docname either way.
    Promise.all([ call({action:"meta"}), call({action:"roles"}),
        call({action:"task_names"}, "wm_dashboard").then(function(d){
          TASK_NAMES=(d && d.task_names) || {};
        }).catch(function(){}) ]).then(function(res){
      var meta=res[0], roles=res[1];
      ST.roles=roles;
      el("wp-who").textContent=(roles.user||"")+(roles.is_approver?" · Approver":"");
      initNew(meta);
      // the Team leaders tab is for whoever keeps a farm's list (farm manager, GM)
      var tlMeta = call({action:"meta"}, "wm_masterplan").then(function(d){
        ST.canTL = !!(d && d.tl_manage);
      }).catch(function(){ ST.canTL=false; });
      call({action:"rate_meta"}, "wm_rates").then(function(d){
        ST.canRates = !!(d && d.can_edit);
        ST.rateTasks = (d && d.tasks) || [];
        return tlMeta.then(buildTabs);
      }).catch(function(){ ST.canRates=false; tlMeta.then(buildTabs); });
    }).catch(function(e){
      el("wp-who").textContent="Load error: "+(e&&e.message?e.message:e);
    });
  }
  // No window.frappe check before booting. This page never reads the global at load
  // time -- the CSRF token is fetched on click, long after Frappe's web bundle has
  // landed -- and the route already refuses Guest server-side. Checking here only
  // meant that when the script happened to run before the bundle, as it does on the
  // app's portal route, the page gave up and told the reader to open a page they
  // already had open.
  boot();
})();