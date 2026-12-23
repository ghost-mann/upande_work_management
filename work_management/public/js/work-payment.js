(function(){
  "use strict";
  var API = "/api/method/wm_payment";

  // ── shared state ──
  var ST = {
    workers: [],        // current payable list (from pay_workers)
    picked: {},         // employee -> row, selected for the run
    bulk: {},           // employee -> {status, amt, nm} ticked for bulk review/send
    canSend: false,     // only HR head / accounting / GM may send work to accounts
    accBulk: {},        // WMPAY name -> {nm, amt} ticked for bulk return-to-unpaid
    accRows: [],        // pending runs loaded so far (the queue is paged, not truncated)
    accStart: 0, accTotal: 0, accAmount: 0, accWeeks: [], accWeek: null, accMore: false,
    farms: [],          // [{farm, workers, owed}] summary across window
    activeFarms: {},    // farm -> 1 (chip filter); empty = all
    isAccounts: false,
    accCount: 0,
    allowRange: false,  // whether Settings offers sending a chosen range of days
    maxSpan: 31         // the longest range one payment may cover
  };

  // ── tiny helpers ──
  function el(id){ return document.getElementById(id); }
  function esc(v){ return (v==null?"":String(v)).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;"}[c];}); }
  // What a task is CALLED, not what it is filed under. Every read here hands back
  // a Task docname, and on a site whose Task autoname is a series that docname is
  // `TASK-2026-00131` -- which is what this screen printed, exports included, and
  // a payment sheet naming ids is no use to whoever signs it. wm_dashboard's
  // task_names action returns {docname: subject}; the fallback is the docname.
  //
  // Grouping keys are deliberately NOT resolved: they key on the docname because
  // that is the identity, and two distinct tasks may share a subject.
  var TASK_NAMES={};
  function taskName(t){ return (t && TASK_NAMES[t]) || t || ""; }
  // What this installation calls the levels. Falls back to the shipped wording
  // so the screen still reads correctly if the template has not loaded.
  var TXN = (window.WM_TAXONOMY || {});
  function TX(key, fallback) { return TXN[key] || fallback; }
  function fmt(n,d){ if(n==null||isNaN(n)) return "—"; return Number(n).toLocaleString("en-KE",{minimumFractionDigits:d||0,maximumFractionDigits:d||0}); }
  function money(n){ if(n==null||isNaN(n)) return "—"; return "KES "+fmt(n,2); }
  function lbl(w){ return (w||"").replace(" - KL",""); }
  function isTW(t){ return (t||"")==="Task Worker"; }

  function toast(msg, kind){
    var t=el("pay-toast"); if(!t) return;
    t.textContent=msg; t.className="toast show"+(kind?(" "+kind):"");
    clearTimeout(t._t); t._t=setTimeout(function(){ t.className="toast"; }, 2600);
  }

  // GET/POST to the single wm_payment endpoint. Writes go as POST with the CSRF token.
  // Every action the server treats as a write (WMG_WRITES in wm_payment and
  // wm_actuals): those refuse anything but a POST, whatever the caller passed.
  var WRITES={pay_bulk_submit:1,pay_bulk_withdraw:1,pay_run_withdraw:1,pay_worker_submit:1,pay_worker_edit_day:1,
    pay_worker_edit_days:1,pay_submit:1,pay_bulk_review:1,pay_worker_review:1,pay_fix_duplicates:1,pay_fix_orphan_refs:1,
    pay_fix_unvalued:1,pay_purge_queue:1,pay_recalc_wages:1,pay_release_inactive:1,pay_round_amounts:1,
    ws_notify:1,ws_delete_rejected:1};
  function call(args, isWrite, method){
    if(WRITES[args.action] || (/^chk_/.test(args.action||"") && !/^chk_(list|detail|issues|dup_groups|dup_detail)$/.test(args.action))) isWrite=true;
    // `method` names another screen's script -- only wm_dashboard, for its
    // task_names map. It is the third argument rather than the second because
    // the second already means isWrite here, unlike the other screens.
    var p=new URLSearchParams();
    for(var k in args){ if(args[k]!=null) p.append(k, args[k]); }
    var ep = method ? ("/api/method/"+method) : API;
    var opt={ headers:{ "Accept":"application/json" }, credentials:"same-origin" };
    if(isWrite){
      opt.method="POST";
      opt.headers["Content-Type"]="application/x-www-form-urlencoded";
      opt.headers["X-Frappe-CSRF-Token"]=(window.frappe&&window.frappe.csrf_token)||"";
      opt.body=p.toString();
      var url=ep;
    } else {
      opt.method="GET";
      var url=ep+"?"+p.toString();
    }
    return fetch(url, opt)
      .then(function(r){ if(!r.ok) throw new Error("HTTP "+r.status); return r.json(); })
      .then(function(j){ return j.message||{}; });
  }

  // ── date range (defaults to the current month-to-date) ──
  function todayISO(){ var d=new Date(); return iso(d); }
  function iso(d){ return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); }
  function monthStartISO(){ var d=new Date(); return iso(new Date(d.getFullYear(), d.getMonth(), 1)); }
  function range(){
    return { from:(el("pf-from").value||""), to:(el("pf-to").value||"") };
  }

  // ════════════════════════════════════════════════
  //  TAB ROUTING
  // ════════════════════════════════════════════════
  function showTab(name){
    // "audit" is deliberately absent: the Payroll audit tab and its panel were
    // taken out of the screen. Its code below still loads and its four server
    // actions still answer, so restoring it is putting the tab back -- but
    // nothing reaches it from the UI now.
    ["checks","build","accounts","issues","mine","insights"].forEach(function(n){
      var p=el("p-"+n); if(p) p.classList.toggle("on", n===name);
    });
    document.querySelectorAll("#pay-tabs button").forEach(function(b){
      b.setAttribute("aria-selected", b.getAttribute("data-tab")===name);
    });
    if(name==="checks")   loadChecks();
    if(name==="build")    loadPayable();
    if(name==="accounts") loadAccounts();
    if(name==="issues")   loadIssues();
    if(name==="mine")     loadMine();
    if(name==="audit")    initAudit();
    if(name==="insights") initInsights();
  }

  // ════════════════════════════════════════════════
  //  INSIGHTS / KPIs — who works, who's owed, what the money feeds
  // ════════════════════════════════════════════════
  var INS={inited:false};
  function initInsights(){
    if(!INS.inited){
      INS.inited=true;
      el("ins-from").value=monthStartISO();
      el("ins-to").value=todayISO();
      call({action:"pay_roles"}).then(function(){});
      el("ins-apply").onclick=loadInsights;
    }
    loadInsights();
  }
  function loadInsights(){
    var b=el("ins-body"); b.className="loading"; b.innerHTML="Loading…";
    var args={action:"pay_insights", from_date:el("ins-from").value, to_date:el("ins-to").value};
    var fsel=el("ins-farm");
    if(fsel && fsel.value) args.farm=fsel.value;
    call(args).then(function(d){
      if(d.error){ b.className=""; b.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      if(fsel && fsel.options.length<=1 && d.farms){
        d.farms.forEach(function(f){ var o=document.createElement("option"); o.value=f; o.textContent=f; fsel.appendChild(o); });
        if(args.farm) fsel.value=args.farm;
      }
      var sc=el("ins-scope");
      if(sc) sc.textContent=((d.window&&d.window.farm)||("All "+TX("top_plural","Farms").toLowerCase()))+" · "+((d.window&&d.window.from)||"")+" → "+((d.window&&d.window.to)||"");
      renderInsights(d, b);
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load: '+esc(e&&e.message?e.message:e)+'</div>'; });
  }
  function insKpi(k,v,u){ return '<div class="kpi"><div class="k">'+k+'</div><div class="v">'+v+'</div><div class="u">'+(u||"")+'</div></div>'; }
  function renderInsights(d, b){
    INS.data=d;
    if(!INS.tab) INS.tab="owed";
    INS.q="";
    var k=d.kpi||{};
    var assigned=d.assigned_workers||0;
    var active=k.active_workers||0;
    var idleN=(d.idle_list||[]).length;
    var util=assigned>0?Math.round(active/assigned*100):null;
    var pool=d.pool_count||0;
    var avail=(d.available_list||[]).length;
    var h='<div class="sech">The workforce</div>';
    h+='<div class="kpis" style="grid-template-columns:repeat(5,1fr)">'+
      insKpi("Workforce", fmt(pool), "active task workers"+((d.window&&d.window.farm)?(" · "+esc(d.window.farm)):"")) +
      insKpi("Available", fmt(avail), "no live assignment — free to deploy")+
      insKpi("Assigned", fmt(assigned), "on live assignments now")+
      insKpi("Working", fmt(active), (util!=null&&util<=100)?(util+"% of assigned confirmed work"):"confirmed work in period")+
      insKpi("Not working", fmt(idleN), "assigned, nothing confirmed yet")+
      insKpi("Mandays", fmt(k.mandays), "confirmed work-days")+
      insKpi("Earned", money(k.earned), "confirmed in period")+
      insKpi("Paid out", money(k.paid_amt), fmt(k.paid_workers)+" people paid")+
      insKpi("Owed", money(k.unpaid_amt), fmt(k.unpaid_workers)+" people waiting")+
      insKpi("Avg / worker", active>0?money((k.earned||0)/active):"—", "earned per active person")+
    '</div>';
    if(util!=null && util>100){
      h+='<div class="note" style="margin:2px 0 6px">Working can exceed Assigned when the period includes confirmed work by people whose assignments have since ended.</div>';
    }
    h+='<div class="sech" style="margin-top:20px">The detail</div>';
    h+='<div id="ins-subtabs" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px"></div>';
    h+='<div style="display:flex;gap:10px;align-items:center;margin-bottom:8px;flex-wrap:wrap">'+
       '<input type="text" id="ins-q" placeholder="'+esc("Filter by name, "+TX("top_singular","Farm").toLowerCase()+" or activity…")+'" style="max-width:320px">'+
       '<span id="ins-count" style="font-size:10px;color:var(--mute);letter-spacing:.06em;text-transform:uppercase;font-weight:600"></span></div>';
    h+='<div id="ins-tablewrap" style="max-height:460px;overflow:auto;border:1px solid var(--faint)"></div>';
    h+='<div id="ins-note" style="font-size:10.5px;color:var(--mute);margin-top:6px"></div>';
    b.className=""; b.innerHTML=h;
    var q=el("ins-q");
    if(q){ q.oninput=function(){ INS.q=(q.value||"").toLowerCase(); drawInsTab(); }; }
    drawInsTab();
  }
  // sub-tab definitions: key, label, dataset, columns, searchable fields, note
  function insDefs(){
    var d=INS.data||{};
    var k=d.kpi||{};
    return [
      {key:"avail", label:"Available", rows:d.available_list||[],
       note:"Active task workers with no live assignment — free to deploy today.",
       search:["nm","emp","farm","designation"], sort:{c:"nm",dir:1},
       cols:[["Worker","nm",0],["ID","emp",0],[TX("top_singular","Farm"),"farm",0],["Designation","designation",0]]},
      {key:"asgd", label:"Assigned", rows:(d.assigned_list||[]).map(function(r){ r.period=(r.latest_from||"")+(r.latest_to?(" → "+r.latest_to):""); return r; }),
       note:"Everyone on a live assignment and the tasks they are on — the deployed workforce right now.",
       search:["nm","emp","farm","task_list"], sort:{c:"assignments",dir:-1},
       cols:[["Worker","nm",0],[TX("top_singular","Farm"),"farm",0],["Assignments","assignments",1],["Tasks","task_count",1],["Task detail","task_list",0],["Latest period","period",0]]},
      {key:"owed", label:"Owed money", rows:d.unpaid_list||[],
       note:"Confirmed work not yet paid — build a run from the first tab to clear it. Sorted biggest first; click any column header to re-sort.",
       search:["nm","emp","farm"], sort:{c:"owed",dir:-1},
       cols:[["Worker","nm",0],[TX("top_singular","Farm"),"farm",0],["Days","days",1],["Owed (KES)","owed",1],["Earliest unpaid","oldest",0],["Latest","newest",0]]},
      {key:"idle", label:"Not working", rows:d.idle_list||[],
       note:"Assigned to live work but no confirmed output in this period — idle, on other duties, or their actuals are still in approval.",
       search:["nm","emp","farm"], sort:{c:"assignments",dir:-1},
       cols:[["Worker","nm",0],[TX("top_singular","Farm"),"farm",0],["Live assignments","assignments",1]]},
      {key:"tasks", label:"Activities", rows:(d.task_costs||[]).map(function(r){
          r.cpu=(r.qty>0)?(r.pay/r.qty):null; return r; }),
       note:"Confirmed labour spend per activity per "+TX("top_singular","Farm").toLowerCase()+". KES/unit is what each unit of output actually cost — the column that exposes expensive work even when the total looks small.",
       search:["label","farm"], sort:{c:"pay",dir:-1},
       cols:[["Activity","label",0],[TX("top_singular","Farm"),"farm",0],["Spend (KES)","pay",1],["Share","share",1],["KES/unit","cpu",1],["Units","qty",1],["People","workers",1],["Mandays","mandays",1]]},
      {key:"top", label:"Top earners", rows:d.top_workers||[],
       note:"Biggest confirmed earners in the period — recognition list and anomaly check in one.",
       search:["nm","emp","farm"], sort:{c:"pay",dir:-1},
       cols:[["Worker","nm",0],[TX("top_singular","Farm"),"farm",0],["Days","days",1],["Output","qty",1],["Earned (KES)","pay",1]]}
    ];
  }
  function drawInsTab(){
    var defs=insDefs();
    var def=null;
    defs.forEach(function(x){ if(x.key===INS.tab) def=x; });
    if(!def){ def=defs[0]; INS.tab=def.key; }
    if(!INS.sorts) INS.sorts={};
    if(!INS.sorts[def.key]) INS.sorts[def.key]={c:def.sort.c, dir:def.sort.dir};
    var srt=INS.sorts[def.key];
    // sub-tab bar with live counts
    var bar=el("ins-subtabs");
    if(bar){
      bar.innerHTML="";
      defs.forEach(function(x){
        var on=(x.key===INS.tab);
        var btn=document.createElement("button");
        btn.type="button";
        btn.innerHTML=esc(x.label)+' <span style="opacity:.7">('+fmt(x.rows.length)+')</span>';
        btn.style.cssText="font-family:inherit;font-size:10px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;padding:6px 13px;cursor:pointer;border-radius:999px;border:1px solid "+(on?"var(--ink)":"var(--line)")+";background:"+(on?"var(--ink)":"#fff")+";color:"+(on?"#fff":"var(--mute)");
        btn.onclick=function(){ INS.tab=x.key; drawInsTab(); };
        bar.appendChild(btn);
      });
    }
    // filter
    var rows=def.rows.slice();
    var qv=INS.q||"";
    if(qv){
      rows=rows.filter(function(r){
        var hit=false;
        def.search.forEach(function(f){ if(String(r[f]||"").toLowerCase().indexOf(qv)>=0) hit=true; });
        return hit;
      });
    }
    // computed share for activities (over the filtered view)
    if(def.key==="tasks"){
      var tot=0; rows.forEach(function(r){ tot+=(r.pay||0); });
      rows.forEach(function(r){ r.share=tot>0?(r.pay/tot*100):0; });
    }
    // sort
    rows.sort(function(a,b){
      var av=a[srt.c], bv=b[srt.c];
      if(av==null&&bv==null) return 0;
      if(av==null) return 1;
      if(bv==null) return -1;
      if(typeof av==="number"||typeof bv==="number") return (Number(av)-Number(bv))*srt.dir;
      return String(av).localeCompare(String(bv))*srt.dir;
    });
    // table
    var wrap=el("ins-tablewrap"); if(!wrap) return;
    if(!rows.length){
      wrap.innerHTML='<div class="empty" style="border:none">'+(qv?"Nothing matches that filter.":"Nothing here for this period — good news on this tab.")+'</div>';
    } else {
      var thStyle="position:sticky;top:0;background:#fff;z-index:1;cursor:pointer;user-select:none;box-shadow:0 1.5px 0 var(--ink)";
      var h='<table style="margin-top:0"><thead><tr>';
      def.cols.forEach(function(c){
        var arrow=(srt.c===c[1])?(srt.dir===1?" ▲":" ▼"):"";
        h+='<th data-sc="'+esc(c[1])+'"'+(c[2]?' class="n"':'')+' style="'+thStyle+'" title="click to sort">'+esc(c[0])+arrow+'</th>';
      });
      h+='</tr></thead><tbody>';
      rows.forEach(function(r){
        h+='<tr>';
        def.cols.forEach(function(c){
          var v=r[c[1]];
          var txt;
          if(c[1]==="share") txt=(v!=null?Math.round(v)+"%":"—");
          else if(c[1]==="cpu") txt=(v!=null?fmt(v,2):"—");
          else if(c[2]) txt=fmt(v);
          else txt=esc(v==null?"—":v);
          var bold=(c[1]==="nm"||c[1]==="label"||c[1]==="owed"||c[1]==="pay");
          h+='<td'+(c[2]?' class="n m"':'')+'>'+(bold?'<b>'+txt+'</b>':txt)+'</td>';
        });
        h+='</tr>';
      });
      h+='</tbody></table>';
      wrap.innerHTML=h;
      wrap.querySelectorAll("th[data-sc]").forEach(function(th){
        th.onclick=function(){
          var c=th.getAttribute("data-sc");
          if(srt.c===c){ srt.dir=srt.dir*-1; } else { srt.c=c; srt.dir=-1; }
          drawInsTab();
        };
      });
      wrap.scrollTop=0;
    }
    var cnt=el("ins-count");
    if(cnt) cnt.textContent=fmt(rows.length)+" of "+fmt(def.rows.length)+" rows";
    var note=el("ins-note");
    if(note) note.textContent=def.note;
  }

  // ════════════════════════════════════════════════
  //  BUILD A RUN
  // ════════════════════════════════════════════════
  function farmsCSV(){
    var keys=Object.keys(ST.activeFarms);
    return keys.length ? keys.join(",") : "";
  }

  function loadPayable(){
    var r=range();
    var box=el("build-body");
    var asked=(ST._paySeq=(ST._paySeq||0)+1);
    box.innerHTML='<div class="sk sk-row"></div><div class="sk sk-row"></div><div class="sk sk-row"></div><div class="sk sk-row"></div>';
    // include_all=1 so paid/submitted workers are shown (greyed), giving the clerk
    // a complete picture of the window rather than a list that empties as runs go out.
    call({ action:"pay_workers", farms:farmsCSV(), from_date:r.from, to_date:r.to, include_all:1 })
      .then(function(d){
        if(asked!==ST._paySeq) return;   // the dates or farms changed meanwhile
        ST.workers = d.workers||[];
        ST.farms   = d.farms||[];
        renderFarmChips();
        renderPayable(d);
        renderBuildKpis(d);
        // work not yet in an approved payroll check is not sent, whatever the list
        // shows -- say which farms, and how much is held back
        var aw=d.awaiting_check||[];
        if(aw.length){
          var tot=0; aw.forEach(function(x){ tot+=x.amount||0; });
          var note=document.createElement("div");
          note.className="err"; note.style.marginBottom="10px";
          note.innerHTML='<b>'+money(tot)+' is not in an approved payroll check and will not be sent:</b> '+aw.map(function(x){
              return esc(x.farm)+' '+fmt(x.worker_days)+' worker-days, '+esc(x.date_from)+' → '+esc(x.date_to)+' ('+money(x.amount)+')'; }).join(" · ")+
            '. See the Payroll checks tab.';
          box.insertBefore(note, box.firstChild);
        }
      })
      .catch(function(e){
        box.innerHTML='<div class="err">Could not load payable workers: '+esc(e.message)+'. Check the <code>wm_payment</code> server script is enabled.</div>';
      });
  }

  function renderBuildKpis(d){
    var payable=0, toreview=0, sent=0;
    ST.workers.forEach(function(w){
      // "Partially sent" still has a genuine payable remainder -- part of a
      // window already sent is not a reason to hide the rest of it here.
      if(w.pay_status==="Unpaid" || w.pay_status==="Partially sent"){ toreview+=1; payable+=(w.payable_amt||0); }
      if((w.sent_amt||0)>0.001){ sent+=1; }
    });
    el("k-owed").textContent=fmt(payable);
    el("k-toreview").textContent=fmt(toreview);
    el("k-sent").textContent=fmt(sent);
  }

  function renderFarmChips(){
    var host=el("pay-farmchips");
    if(!ST.farms.length){ host.innerHTML=""; return; }
    var h='<div class="fchip allchip'+(Object.keys(ST.activeFarms).length?"":" on")+'" data-farm="">All '+esc(TX("top_plural","Farms")).toLowerCase()+'</div>';
    ST.farms.forEach(function(f){
      var on=ST.activeFarms[f.farm]?" on":"";
      h+='<div class="fchip'+on+'" data-farm="'+esc(f.farm)+'">'+esc(f.farm)+
         ' <span class="fc-mini">'+fmt(f.workers)+'w &middot; '+money(f.owed)+'</span></div>';
    });
    host.innerHTML=h;
    host.querySelectorAll(".fchip").forEach(function(chip){
      chip.onclick=function(){
        var farm=chip.getAttribute("data-farm");
        if(farm===""){ ST.activeFarms={}; }
        else if(ST.activeFarms[farm]){ delete ST.activeFarms[farm]; }
        else { ST.activeFarms[farm]=1; }
        loadPayable();
      };
    });
  }

  function passesSearch(w){
    var q=(el("pf-search").value||"").trim().toLowerCase();
    if(!q) return true;
    return ((w.emp_name||"")+" "+(w.emp||"")).toLowerCase().indexOf(q)>=0;
  }

  function renderPayable(d){
    var box=el("build-body");
    var rows=(ST.workers||[]).filter(passesSearch);
    if(!rows.length){
      box.innerHTML='<div class="empty"><b>No workers here</b>No confirmed work matches this window and filter. Widen the dates or clear the '+esc(TX("top_singular","Farm")).toLowerCase()+' filter.</div>';
      return;
    }
    var order={"Unpaid":0,"Partially sent":0,"Sent to payroll":1,"Paid":2};
    rows.sort(function(a,b){
      var oa=order[a.pay_status]!=null?order[a.pay_status]:0, ob=order[b.pay_status]!=null?order[b.pay_status]:0;
      if(oa!==ob) return oa-ob;
      return (b.payable_amt||0)-(a.payable_amt||0);
    });
    var h='<div class="filters" style="margin-bottom:10px;padding:8px 14px;gap:8px"><span class="hint" id="pw-count">'+
      fmt(rows.length)+' of '+fmt((ST.workers||[]).length)+' workers</span>'+
      '<span class="hint" id="bulk-info" style="font-weight:600;color:var(--ink)"></span><span style="flex:1"></span>'+
      (ST.canSend?'<button type="button" class="btn good sm" id="bulk-send" style="display:none">Review &amp; send to payroll</button>':'')+
      '<button type="button" class="btn sm" id="bulk-clear" style="display:none">Clear</button>'+
      '<span class="hint" id="bulk-hint">'+(ST.canSend
        ? 'Tick workers to send them for payroll processing in one go, or open each one for the full check first.'
        : 'You can review and audit here. Sending work to payroll is done by the HR head, accounting or the general manager.')+'</span></div>';
    h+='<div class="tablewrap"><div class="tablescroll"><table><thead><tr>'+
      '<th class="c" style="width:34px"><input type="checkbox" id="bulk-all" title="Select every actionable worker shown"></th>'+
      '<th>Worker</th><th>ID</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Period worked</th><th class="n">Tasks</th><th class="n">Days</th><th class="n">Qty</th>'+
      '<th class="n">Earned KES</th><th class="n">Paid KES</th><th class="n">Unpaid KES</th><th class="c">Status</th><th class="c">Actions</th></tr></thead><tbody>';
    var tq=0, te=0, tp=0, tu=0;
    rows.forEach(function(w){
      // payable_amt: what's actually still sendable -- excludes anything
      // already sent (payment_ref set) even if it isn't confirmed Paid yet,
      // so a mid-week partial send never blocks or double-counts the rest.
      var unpaid=w.payable_amt||0;
      tq+=(w.qty||0); te+=(w.owed||0); tp+=(w.paid_amt||0); tu+=unpaid;
      var acts='<button type="button" class="btn sm" data-review="'+esc(w.emp)+'">Review</button>';
      if(ST.canSend && (w.pay_status==="Unpaid" || w.pay_status==="Partially sent")){
        acts+=' <button type="button" class="btn good sm" data-send="'+esc(w.emp)+'" data-nm="'+esc(w.emp_name||w.emp)+'" data-amt="'+unpaid+'">Send to payroll</button>';
      }
      var actionable=(w.pay_status==="Unpaid" || w.pay_status==="Partially sent") && unpaid>0.001;
      var cb=actionable?
        '<input type="checkbox" class="bpick" data-emp="'+esc(w.emp)+'" data-status="'+esc(w.pay_status)+'" data-amt="'+unpaid+'" data-nm="'+esc(w.emp_name||w.emp)+'"'+(ST.bulk[w.emp]?" checked":"")+'>':'';
      var runRef=w.run_ref?('<div style="font-size:9px;color:var(--mute);margin-top:2px">'+esc(w.run_ref)+
        ((w.sent_amt||0)>0.001?' · '+money(w.sent_amt)+' of this already sent':'')+'</div>'):'';
      h+='<tr data-emp="'+esc(w.emp)+'" class="'+(w.pay_status==="Paid"?"notpay":"")+(ST.bulk[w.emp]?" picked":"")+'">'+
        '<td class="c">'+cb+'</td>'+
        '<td><span class="rowlink" data-review="'+esc(w.emp)+'">'+esc(w.emp_name||w.emp)+'</span>'+
        (w.disc_days?' <span class="rowlink" data-wrdisc="'+esc(w.emp)+'" title="'+w.disc_days+' day-row'+(w.disc_days>1?'s':'')+' recorded on marked-Absent days — open the Discrepancies tab" style="color:#b91c1c;font-weight:700;font-size:11px">&#9873;'+w.disc_days+'</span>':'')+
        '</td>'+
        '<td class="m">'+esc(w.emp)+'</td>'+
        '<td>'+esc(w.farm||"—")+'</td>'+
        '<td class="m">'+esc(dshort(w.wfrom))+' &rarr; '+esc(dshort(w.wto))+'</td>'+
        '<td class="n m">'+fmt(w.tasks)+'</td>'+
        '<td class="n m">'+fmt(w.days)+'</td>'+
        '<td class="n m">'+fmt(w.qty)+'</td>'+
        '<td class="n m">'+money(w.owed)+'</td>'+
        '<td class="n m">'+money(w.paid_amt)+'</td>'+
        '<td class="n m">'+money(unpaid)+'</td>'+
        '<td class="c">'+payTag(w.pay_status)+runRef+'</td>'+
        '<td class="c" style="white-space:nowrap">'+acts+'</td></tr>';
    });
    h+='</tbody><tfoot><tr><th colspan="7">TOTAL &middot; '+fmt(rows.length)+' workers</th>'+
       '<th class="n">'+fmt(tq)+'</th><th class="n">'+fmt(te,2)+'</th><th class="n">'+fmt(tp,2)+'</th><th class="n">'+fmt(tu,2)+'</th>'+
       '<th colspan="2"></th></tr></tfoot></table></div></div>';
    h+='<div class="note">Unpaid &rarr; review the worker and send to payroll &middot; Sent &rarr; Paid once payroll submits the Salary Slip. Each send raises a single-worker Additional Salary automatically; unpaid day-rows can be corrected inside Review. Bulk: tick the workers and hit <b>Review &amp; send to payroll</b> &mdash; each worker still gets their own payment reference.</div>';
    box.innerHTML=h;
    box.querySelectorAll("[data-review]").forEach(function(a){
      a.onclick=function(){ openWorkerReview(a.getAttribute("data-review"), payWindow()); };
    });
    box.querySelectorAll("[data-send]").forEach(function(b){
      b.onclick=function(){
        approveWorker(b.getAttribute("data-send"), b.getAttribute("data-nm"),
          parseFloat(b.getAttribute("data-amt"))||0, payWindow());
      };
    });
    box.querySelectorAll("[data-wrdisc]").forEach(function(a){
      a.onclick=function(ev){ ev.stopPropagation(); openWorkerReview(a.getAttribute("data-wrdisc"), payWindow(), "wr-disc"); };
    });
    wireBulk(box);
  }

  // ── bulk review / send-to-payroll across ticked workers ──
  function wireBulk(box){
    // drop stale picks that no longer exist or stopped being actionable
    var live={};
    box.querySelectorAll("input.bpick").forEach(function(cb){
      var emp=cb.getAttribute("data-emp");
      live[emp]=1;
      if(ST.bulk[emp]){
        ST.bulk[emp]={status:cb.getAttribute("data-status"), amt:parseFloat(cb.getAttribute("data-amt"))||0, nm:cb.getAttribute("data-nm")};
      }
      cb.onchange=function(){
        var tr=cb.closest("tr");
        if(cb.checked){
          ST.bulk[emp]={status:cb.getAttribute("data-status"), amt:parseFloat(cb.getAttribute("data-amt"))||0, nm:cb.getAttribute("data-nm")};
          if(tr) tr.classList.add("picked");
        } else {
          delete ST.bulk[emp];
          if(tr) tr.classList.remove("picked");
        }
        syncBulkBar();
      };
    });
    Object.keys(ST.bulk).forEach(function(emp){ if(!live[emp]) delete ST.bulk[emp]; });
    var all=el("bulk-all");
    if(all){
      all.onchange=function(){
        box.querySelectorAll("input.bpick").forEach(function(cb){
          cb.checked=all.checked;
          cb.onchange();
        });
      };
    }
    var bc=el("bulk-clear");
    if(bc){ bc.onclick=function(){ ST.bulk={}; renderPayable(); }; }
    var bs=el("bulk-send");
    if(bs){ bs.onclick=bulkReviewSend; }
    syncBulkBar();
  }

  function bulkSets(){
    var toReview=[], all=[], amt=0;
    Object.keys(ST.bulk).forEach(function(emp){
      var p=ST.bulk[emp];
      if(p.status==="Unpaid") toReview.push(emp);
      all.push(emp); amt+=p.amt;
    });
    return {toReview:toReview, all:all, amt:amt};
  }

  function syncBulkBar(){
    var s=bulkSets(), n=s.all.length;
    var info=el("bulk-info"), bs=el("bulk-send"), bc=el("bulk-clear"), hint=el("bulk-hint");
    if(!info) return;
    if(!n){
      info.textContent="";
      if(bs) bs.style.display="none";
      if(bc) bc.style.display="none";
      if(hint) hint.style.display="";
      return;
    }
    if(hint) hint.style.display="none";
    info.textContent=fmt(n)+" selected · "+money(s.amt);
    if(bs){ bs.style.display=""; bs.textContent="Send "+fmt(n)+" to payroll · "+money(s.amt); }
    if(bc) bc.style.display="";
  }

  function chunkCalls(action, emps, win, done){
    // sequential batches so big selections never hit the request timeout
    var SIZE=25, i=0, agg={results:[], sent:0, sent_total:0, errors:0, workers_reviewed:0, rows_reviewed:0};
    function step(){
      if(i>=emps.length){ done(null, agg); return; }
      var batch=emps.slice(i, i+SIZE); i+=SIZE;
      call({ action:action, employees:batch.join(","), from_date:(win.from||""), to_date:(win.to||""),
             days:(win.days||"") }, true)
        .then(function(d){
          if(d.error){ done(new Error(d.error), agg); return; }
          agg.results=agg.results.concat(d.results||[]);
          agg.sent+=(d.sent||0); agg.sent_total+=(d.sent_total||0); agg.errors+=(d.errors||0);
          agg.workers_reviewed+=(d.workers_reviewed||0); agg.rows_reviewed+=(d.rows_reviewed||0);
          step();
        })
        .catch(function(e){ done(e, agg); });
    }
    step();
  }

  function bulkReviewSend(){
    var s=bulkSets();
    if(!s.all.length){ toast("Tick at least one worker","bad"); return; }
    var win=payWindow();
    confirmModal(
      "Send "+fmt(s.all.length)+" workers to payroll",
      '<p style="margin:0 0 10px">Send <b>'+fmt(s.all.length)+' workers</b> totalling <b>'+money(s.amt)+'</b> for payroll processing?</p>'+
      '<p style="margin:0 0 10px">Work is <b>'+esc(spanNote())+'</b>.</p>'+
      '<p class="note" style="margin:0">Each worker gets their own Additional Salary (exactly as when sent one at a time) and lands in <b>Awaiting payroll</b> as Unpaid — Paid once payroll submits the Salary Slip. Your user and the time are stamped on every included day-row.</p>',
      "Send all to payroll",
      function(){
        var bs=el("bulk-send"); if(bs){ bs.disabled=true; bs.textContent="Sending…"; }
        chunkCalls("pay_bulk_submit", s.all, win, function(err, agg){
          if(bs) bs.disabled=false;
          var errs=(agg.results||[]).filter(function(r){ return r.error; });
          if(err){ toast("Bulk send stopped: "+err.message,"bad"); }
          else if(errs.length){
            toast(fmt(agg.sent)+" sent ("+money(agg.sent_total)+") · "+fmt(errs.length)+" skipped: "+errs.slice(0,3).map(function(r){ return r.employee+" — "+r.error; }).join("; ")+(errs.length>3?"…":""),"bad");
          } else {
            toast(fmt(agg.sent)+" workers sent to payroll · "+money(agg.sent_total),"good");
          }
          ST.bulk={};
          win.refresh();
        });
      },
      "good"
    );
  }

  // ── pay weeks ─────────────────────────────────────────────────────────
  // Workers are paid by the week, so the Pay workers tab picks a WEEK rather
  // than two loose dates: a window that straddles weeks cannot be sent as one
  // payment anyway, so offering free dates only invited windows that split.
  var PW = { start:null, endsOn:"Sunday", custom:false };
  function pwSetMode(custom){
    PW.custom=!!custom;
    var wkGrp=el("pw-prev") ? el("pw-prev").parentNode.parentNode : null;
    if(wkGrp) wkGrp.style.display = PW.custom ? "none" : "";
    if(el("pw-custom-grp")) el("pw-custom-grp").style.display = PW.custom ? "" : "none";
    if(el("pw-mode")) el("pw-mode").textContent = PW.custom ? "Back to pay weeks" : "Custom range";
    pwRangeHint();
    if(PW.custom){
      // seed the range from the week on screen so nothing jumps
      if(el("pf-from-v") && !el("pf-from-v").value) el("pf-from-v").value=el("pf-from").value||"";
      if(el("pf-to-v") && !el("pf-to-v").value) el("pf-to-v").value=el("pf-to").value||"";
    } else {
      pwApply(PW.start||pwLatestCompleteStart());
    }
  }
  function pwApplyRange(){
    var a=el("pf-from-v").value||"", b=el("pf-to-v").value||"";
    if(!a || !b){ toast("Pick both dates","bad"); return; }
    if(a>b){ toast("The start date is after the end date","bad"); return; }
    el("pf-from").value=a; el("pf-to").value=b;
    if(el("pw-note")) el("pw-note").textContent="";
    loadPayable();
  }
  function pwStartWd(){
    var names=["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"];
    var i=names.indexOf(PW.endsOn); if(i<0) i=6;
    return (i+1)%7;                       // weekday the pay week begins on
  }
  function pwWeekStart(d){
    var wd=(d.getDay()+6)%7;              // JS Sun=0 → Mon=0 basis
    var back=((wd - pwStartWd())%7+7)%7;
    var s=new Date(d.getTime()); s.setDate(s.getDate()-back); s.setHours(0,0,0,0);
    return s;
  }
  function pwISO(d){
    return d.getFullYear()+"-"+("0"+(d.getMonth()+1)).slice(-2)+"-"+("0"+d.getDate()).slice(-2);
  }
  function pwFmt(d){
    var m=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    return d.getDate()+" "+m[d.getMonth()];
  }
  function pwLatestCompleteStart(){
    // the most recent week that has already closed
    var t=new Date(); t.setHours(0,0,0,0);
    var cur=pwWeekStart(t);
    var prev=new Date(cur.getTime()); prev.setDate(prev.getDate()-7);
    return prev;
  }
  function pwApply(start, reload){
    PW.start=start;
    if(PW.custom) return;
    var end=new Date(start.getTime()); end.setDate(end.getDate()+6);
    el("pf-from").value=pwISO(start);
    el("pf-to").value=pwISO(end);
    if(el("pw-label")) el("pw-label").textContent=pwFmt(start)+" → "+pwFmt(end)+" "+end.getFullYear();
    var t=new Date(); t.setHours(0,0,0,0);
    var open=end.getTime()>=t.getTime();
    if(el("pw-note")){
      el("pw-note").innerHTML = open
        ? '<span style="color:var(--warn)">This week is still in progress — it can be sent once it closes.</span>'
        : 'Completed week. Sending creates one payment per worker for this week.';
    }
    if(el("pw-next")) el("pw-next").disabled = false;
    if(reload!==false) loadPayable();
  }
  function pwStep(n){
    var s=new Date((PW.start||pwLatestCompleteStart()).getTime());
    s.setDate(s.getDate()+7*n);
    pwApply(s);
  }

  // How many days one payment should cover, or 0 for "group into pay weeks".
  // Pay-week mode sends nothing and the server groups as it always has. Custom
  // range means the operator picked the dates themselves, so the send covers
  // exactly those dates -- but only where Settings offers ranges; otherwise the
  // range is a review filter and sending still groups into weeks.
  function sendSpanDays(){
    if(!PW.custom || !ST.allowRange) return 0;
    var r=range();
    if(!r.from || !r.to) return 0;
    var a=new Date(r.from+"T00:00:00"), b=new Date(r.to+"T00:00:00");
    if(isNaN(a.getTime()) || isNaN(b.getTime())) return 0;
    var n=Math.round((b.getTime()-a.getTime())/86400000)+1;
    return n>0 ? n : 0;
  }
  function spanNote(){
    var n=sendSpanDays();
    if(!n) return "grouped into pay weeks — one payment per worker per completed week";
    return "one payment per worker covering the "+n+" day"+(n>1?"s":"")+" you selected";
  }
  function pwRangeHint(){
    var h=el("pw-range-hint");
    if(!h) return;
    h.textContent = ST.allowRange
      ? "Sending covers exactly the range you pick, as one payment per worker (up to "+(ST.maxSpan||31)+" days)."
      : "Sending still creates one payment per pay week, whatever range you review.";
  }

  function payWindow(){
    var r=range();
    return { from:r.from, to:r.to, days:sendSpanDays(),
             refresh:function(){ loadPayable(); refreshAccountsCount(); } };
  }

  function workerByEmp(emp){
    for(var i=0;i<ST.workers.length;i++){ if(ST.workers[i].emp===emp) return ST.workers[i]; }
    return null;
  }
  function setPick(emp, on){
    var w=workerByEmp(emp);
    if(!w || !w.payable) return;
    if(on) ST.picked[emp]=w; else delete ST.picked[emp];
  }
  function togglePick(emp, on){
    setPick(emp, on);
    var tr=document.querySelector('#build-body tr[data-emp="'+emp.replace(/"/g,'\\\"')+'"]');
    if(tr) tr.classList.toggle("picked", !!ST.picked[emp]);
    syncSelectionKpis();
  }

  function syncSelectionKpis(){ /* selection dock removed — workers are paid one at a time */ }

  function clearPicks(){
    ST.picked={};
    document.querySelectorAll("#build-body input.pick").forEach(function(cb){ cb.checked=false; });
    document.querySelectorAll("#build-body tr.picked").forEach(function(tr){ tr.classList.remove("picked"); });
    var pa=el("pick-all"); if(pa) pa.checked=false;
    syncSelectionKpis();
  }

  // ── create + submit the run ──
  function createRun(){
    var keys=Object.keys(ST.picked);
    if(!keys.length){ toast("Select at least one worker","bad"); return; }
    var r=range();
    var title=(el("dk-runtitle").value||"").trim();
    var total=0; keys.forEach(function(k){ total += (ST.picked[k].owed||0); });

    confirmModal(
      "Create payment run",
      '<p style="margin:0 0 10px">This creates a run for <b>'+keys.length+' worker'+(keys.length===1?"":"s")+'</b> totalling <b>'+money(total)+'</b> and submits it to Accounts for release.</p>'+
      '<p class="note" style="margin:0">Only confirmed, unpaid, payroll-counted work in the selected date window is included. Accounts marks it paid to stamp the worker rows.</p>',
      "Create & submit",
      function(){
        el("dk-create").disabled=true;
        call({
          action:"pay_submit",
          title:title,
          workers:keys.join(","),
          submit_now:1,
          from_date:r.from,
          to_date:r.to
        }, true).then(function(d){
          el("dk-create").disabled=false;
          if(d.error){ toast(d.error,"bad"); return; }
          toast("Run "+(d.name||"")+" submitted · "+money(d.amount),"good");
          ST.picked={};
          loadPayable();
          refreshAccountsCount();
        }).catch(function(e){
          el("dk-create").disabled=false;
          toast("Could not create run: "+e.message,"bad");
        });
      }
    );
  }

  // ════════════════════════════════════════════════
  //  WORKER DETAIL
  // ════════════════════════════════════════════════
  function openWorkerDetail(emp){
    var r=range();
    var m=el("pay-detail-modal");
    var card=m.querySelector(".modal-card");
    if(card) card.classList.remove("xl");
    ["pd-approve","pd-review"].forEach(function(id){ var x=el(id); if(x){ x.style.display="none"; x.onclick=null; } });
    el("pd-name").firstChild.textContent="Worker";
    el("pd-sub").textContent=emp;
    el("pd-body").innerHTML='<div class="loading">Loading jobs…</div>';
    m.classList.add("on");
    call({ action:"pay_worker_detail", employee:emp, from_date:r.from, to_date:r.to })
      .then(function(d){
        el("pd-name").firstChild.textContent=d.employee_name||emp;
        el("pd-sub").textContent=emp+" · "+fmt(d.total_days)+" day"+(d.total_days===1?"":"s")+" · "+money(d.total_owed);
        var jobs=d.jobs||[];
        if(!jobs.length){
          el("pd-body").innerHTML='<div class="empty">No unpaid confirmed jobs in this window.</div>';
          return;
        }
        var h='<div class="tablewrap"><div class="tablescroll"><table><thead><tr>'+
          '<th>Date</th><th>Task</th><th>'+esc(TX("top_singular","Farm"))+'</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Amount</th></tr></thead><tbody>';
        jobs.forEach(function(j){
          h+='<tr><td>'+esc(j.wdate||"")+'</td><td>'+esc(taskName(j.task))+'</td><td>'+esc(lbl(j.farm)||"")+'</td>'+
             '<td class="n m">'+fmt(j.qty)+'</td><td class="n m">'+fmt(j.rate,2)+'</td><td class="n m">'+money(j.amount)+'</td></tr>';
        });
        h+='</tbody><tfoot><tr><td colspan="5">Total owed</td><td class="n m">'+money(d.total_owed)+'</td></tr></tfoot></table></div></div>';
        el("pd-body").innerHTML=h;
      })
      .catch(function(e){ el("pd-body").innerHTML='<div class="err">Could not load worker detail.</div>'; });
  }

  // ════════════════════════════════════════════════
  //  AWAITING PAYROLL
  // ════════════════════════════════════════════════
  function loadAccounts(reset){
    var box=el("accounts-body");
    if(reset!==false){ ST.accStart=0; ST.accRows=[]; }
    if(!ST.accRows.length) box.innerHTML='<div class="sk sk-row"></div><div class="sk sk-row"></div>';
    var args={ action:"pay_pending", start:ST.accStart||0, limit:200 };
    if(ST.accWeek) args.payroll_date=ST.accWeek;
    // same filters the Pay workers tab offers, applied server-side so the
    // totals and the paging describe the filtered queue, not just this page
    var afl=Object.keys(ST.accFarms||{});
    if(afl.length) args.farms=afl.join(",");
    if(ST.accFrom) args.from_date=ST.accFrom;
    if(ST.accTo)   args.to_date=ST.accTo;
    if(ST.accQ)    args.q=ST.accQ;
    var asked=(ST._accSeq=(ST._accSeq||0)+1);
    call(args).then(function(d){
      if(asked!==ST._accSeq) return;   // filtered again meanwhile: these rows are not its
      ST.accRows=(ST.accRows||[]).concat(d.pending||[]);
      ST.accTotal=d.total||0;
      ST.accAmount=d.total_amount||0;
      ST.accWeeks=d.weeks||[];
      ST.accFarmList=d.farms||[];
      ST.accQueueTotal=(d.queue_total!=null?d.queue_total:d.total)||0;
      ST.accFiltered=!!d.filtered;
      ST.accMore=!!d.has_more;
      ST.accStart=(d.start||0)+(d.returned||0);
      ST.accCount=ST.accTotal;
      updateAccBadge();
      renderAccounts();
    }).catch(function(e){
      box.innerHTML='<div class="err">Could not load pending runs: '+esc(e.message)+'</div>';
    });
  }
  function accFilterBar(){
    var chips='';
    (ST.accFarmList||[]).forEach(function(f){
      chips+='<div class="fchip'+(ST.accFarms&&ST.accFarms[f.farm]?" on":"")+'" data-accfarm="'+esc(f.farm)+'">'+
             esc(f.farm)+' <b>'+fmt(f.n)+'</b></div>';
    });
    var showing=ST.accFiltered
      ? (fmt(ST.accTotal)+' of '+fmt(ST.accQueueTotal)+' runs match')
      : (fmt(ST.accTotal)+' run'+(ST.accTotal===1?'':'s')+' in the queue');
    return '<div class="filters" style="margin-bottom:10px">'+
      '<div class="fgrp"><label class="fl" for="ac-q">Find worker or reference</label>'+
        '<input type="text" id="ac-q" placeholder="Name, ID or WMPAY&hellip;" value="'+esc(ST.accQ||"")+'"></div>'+
      '<div class="fgrp"><label class="fl" for="ac-from">Work period</label>'+
        '<div style="display:flex;align-items:center;gap:6px">'+
          '<input type="date" id="ac-from" value="'+esc(ST.accFrom||"")+'">'+
          '<span class="hint">to</span>'+
          '<input type="date" id="ac-to" value="'+esc(ST.accTo||"")+'"></div></div>'+
      '<button class="btn" id="ac-apply">Apply</button>'+
      '<button class="btn" id="ac-reset" style="border-color:var(--line);color:var(--mute)">Reset</button>'+
      '<span style="flex:1"></span><span class="hint">'+showing+'</span>'+
      (chips?'</div><div class="farmchips" style="margin-bottom:10px">'+
        '<div class="fchip allchip'+(Object.keys(ST.accFarms||{}).length?"":" on")+'" data-accfarm="">All '+esc(TX("top_plural","Farms")).toLowerCase()+'</div>'+chips+'</div>'
       :'</div>');
  }

  function wireAccFilters(box){
    function apply(){
      ST.accQ=(el("ac-q")?el("ac-q").value:"").trim();
      ST.accFrom=el("ac-from")?el("ac-from").value:"";
      ST.accTo=el("ac-to")?el("ac-to").value:"";
      ST.accBulk={}; loadAccounts(true);
    }
    if(el("ac-apply")) el("ac-apply").onclick=apply;
    if(el("ac-q")) el("ac-q").onkeydown=function(ev){ if(ev.key==="Enter") apply(); };
    if(el("ac-reset")) el("ac-reset").onclick=function(){
      ST.accQ=""; ST.accFrom=""; ST.accTo=""; ST.accFarms={}; ST.accWeek=null; ST.accBulk={};
      loadAccounts(true);
    };
    box.querySelectorAll("[data-accfarm]").forEach(function(c){
      c.onclick=function(){
        var f=c.getAttribute("data-accfarm");
        ST.accFarms=ST.accFarms||{};
        if(!f){ ST.accFarms={}; }
        else if(ST.accFarms[f]){ delete ST.accFarms[f]; }
        else { ST.accFarms[f]=1; }
        ST.accBulk={}; loadAccounts(true);
      };
    });
  }

  function renderAccounts(){
    var box=el("accounts-body"), rows=ST.accRows||[];
    var bn=el("pay-acc-banner");
    if(!ST.isAccounts){
      bn.innerHTML='<div class="banner info"><b>View only.</b> You can see runs sent to payroll here. Paid is set automatically once payroll submits the Salary Slip.</div>';
    } else { bn.innerHTML=''; }
    if(!ST.accTotal && !ST.accFiltered && !ST.accWeek){
      box.innerHTML=accFilterBar()+'<div class="empty"><b>Nothing awaiting payroll</b>Runs you send from the Pay workers tab appear here until payroll submits the Salary Slip that pays them.</div>';
      wireAccFilters(box);
      return;
    }
    if(!ST.accTotal){
      box.innerHTML=accFilterBar()+'<div class="empty"><b>Nothing matches these filters</b>'+
        fmt(ST.accQueueTotal)+' run'+(ST.accQueueTotal===1?'':'s')+' in the queue overall &mdash; widen the dates, clear the '+esc(TX("top_singular","Farm")).toLowerCase()+' or the search.</div>';
      wireAccFilters(box);
      return;
    }
    var h=accFilterBar();
    // pay weeks: payroll picks up a week at a time, so the queue is filtered by week
    h+='<div class="filters" style="margin-bottom:10px;padding:8px 14px;gap:6px;flex-wrap:wrap">'+
      '<span class="hint" style="font-weight:600;color:var(--ink)">Pay week</span>'+
      '<button type="button" class="btn sm'+(ST.accWeek?"":" good")+'" data-accwk="">All · '+fmt(ST.accTotal)+'</button>';
    (ST.accWeeks||[]).forEach(function(w){
      h+='<button type="button" class="btn sm'+(ST.accWeek===w.payroll_date?" good":"")+'" data-accwk="'+esc(w.payroll_date)+'">'+
         esc(dshort(w.period_from))+' → '+esc(dshort(w.period_to))+' · '+fmt(w.n)+'</button>';
    });
    h+='</div>';
    h+='<div class="filters" style="margin-bottom:10px;padding:8px 14px;gap:8px">'+
      '<label style="display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:600;cursor:pointer"><input type="checkbox" id="aw-all"> Select all shown</label>'+
      '<span class="hint" id="aw-info" style="font-weight:600;color:var(--ink)"></span><span style="flex:1"></span>'+
      '<span class="hint">Showing '+fmt(rows.length)+' of '+fmt(ST.accTotal)+' · '+money(ST.accAmount)+' in the queue</span>'+
      '<button type="button" class="btn sm" id="aw-return" style="display:none;color:var(--warn);border-color:#fde68a">Return selected to unpaid</button>'+
      '</div>';
    h+='<div class="runlist">';
    rows.forEach(function(r){ h+=runCard(r, ST.isAccounts); });
    h+='</div>';
    if(ST.accMore){
      h+='<div style="text-align:center;margin-top:12px"><button type="button" class="btn" id="aw-more">Load next 200 &middot; '+
         fmt(ST.accTotal-rows.length)+' still to show</button></div>';
    }
    box.innerHTML=h;
    wireAccFilters(box);
    box.querySelectorAll("[data-accwk]").forEach(function(b){
      b.onclick=function(){ ST.accWeek=b.getAttribute("data-accwk")||null; ST.accBulk={}; loadAccounts(true); };
    });
    if(el("aw-more")) el("aw-more").onclick=function(){ loadAccounts(false); };
    wireRunCards(box);
    wireAccBulk(box);
  }

  function runCard(r, canPay){
    var foot='';
    if(r.employee){
      foot+='<button type="button" class="btn sm" data-wreview="'+esc(r.employee)+'" data-from="'+esc(r.period_from||"")+'" data-to="'+esc(r.period_to||"")+'">Review worker</button>';
    }
    foot+='<button type="button" class="btn sm" data-view="'+esc(r.name)+'">View lines</button>';
    foot+='<button type="button" class="btn sm" data-withdraw="'+esc(r.name)+'" data-nm="'+esc(r.employee_name||r.run_title||r.name)+'" style="color:var(--warn);border-color:#fde68a">Return to unpaid</button>';
    return '<div class="runcard">'+
      '<div class="rc-head">'+
        '<input type="checkbox" class="awpick" data-name="'+esc(r.name)+'" data-nm="'+esc(r.employee_name||r.run_title||r.name)+'" data-amt="'+(r.amount||0)+'" title="Select for bulk return to unpaid" style="margin:0 10px 0 0;flex-shrink:0;align-self:center"'+(ST.accBulk[r.name]?" checked":"")+'>'+
        '<div style="flex:1"><div class="rc-title">'+esc(r.run_title||r.name)+'</div>'+
        '<div class="rc-sub">'+esc(r.name)+' · prepared by '+esc(r.prepared_by||"—")+' · '+esc(r.payroll_date||"")+
        (r.period_from?' · work '+esc(dshort(r.period_from))+' → '+esc(dshort(r.period_to)):'')+'</div></div>'+
        '<span class="tag pending">Unpaid</span>'+
      '</div>'+
      '<div class="rc-figs">'+
        '<div class="rc-fig"><div class="rf-k">Worker'+(r.total_workers===1?'':'s')+'</div><div class="rf-v">'+(r.total_workers===1?esc(r.employee_name||"1"):fmt(r.total_workers))+'</div></div>'+
        '<div class="rc-fig"><div class="rf-k">Amount</div><div class="rf-v">'+money(r.amount)+'</div></div>'+
      '</div>'+
      (r.candidate_slip
        ? '<div class="note" style="margin:0 0 10px;color:var(--warn)">A submitted Salary Slip already covers this pay date but doesn\'t reference it -- '+
          '<a href="/app/salary-slip/'+encodeURIComponent(r.candidate_slip)+'" target="_blank">'+esc(r.candidate_slip)+'</a>. '+
          'Not fixed automatically; check whether that slip should carry this run\'s Additional Salary.</div>'
        : '')+
      '<div class="rc-foot">'+foot+'</div>'+
    '</div>';
  }

  function accountsWindow(r){
    return { from:r&&r.getAttribute?(r.getAttribute("data-from")||""):(r||{}).period_from||"",
             to:r&&r.getAttribute?(r.getAttribute("data-to")||""):(r||{}).period_to||"",
             refresh:function(){ loadAccounts(); refreshAccountsCount(); loadPayable(); } };
  }

  function wireRunCards(box){
    box.querySelectorAll("[data-view]").forEach(function(b){
      b.onclick=function(){ openRunDetail(b.getAttribute("data-view")); };
    });
    box.querySelectorAll("[data-wreview]").forEach(function(b){
      b.onclick=function(){ openWorkerReview(b.getAttribute("data-wreview"), accountsWindow(b)); };
    });
    box.querySelectorAll("[data-withdraw]").forEach(function(b){
      b.onclick=function(){ withdrawRun(b.getAttribute("data-withdraw"), b.getAttribute("data-nm")); };
    });
  }

  function wireAccBulk(box){
    var live={};
    box.querySelectorAll("input.awpick").forEach(function(cb){
      var nm=cb.getAttribute("data-name");
      live[nm]=1;
      cb.onchange=function(){
        if(cb.checked) ST.accBulk[nm]={nm:cb.getAttribute("data-nm"), amt:parseFloat(cb.getAttribute("data-amt"))||0};
        else delete ST.accBulk[nm];
        syncAccBulk();
      };
    });
    Object.keys(ST.accBulk).forEach(function(k){ if(!live[k]) delete ST.accBulk[k]; });
    var all=el("aw-all");
    if(all){ all.onchange=function(){ box.querySelectorAll("input.awpick").forEach(function(cb){ cb.checked=all.checked; cb.onchange(); }); }; }
    var rb=el("aw-return");
    if(rb){ rb.onclick=bulkWithdraw; }
    syncAccBulk();
  }
  function syncAccBulk(){
    var keys=Object.keys(ST.accBulk);
    var info=el("aw-info"), rb=el("aw-return"), hint=el("aw-hint");
    if(!info) return;
    if(!keys.length){ info.textContent=""; if(rb) rb.style.display="none"; if(hint) hint.style.display=""; return; }
    var amt=0; keys.forEach(function(k){ amt+=ST.accBulk[k].amt; });
    info.textContent=fmt(keys.length)+" selected · "+money(amt);
    if(hint) hint.style.display="none";
    if(rb){ rb.style.display=""; rb.textContent="Return "+fmt(keys.length)+" to unpaid"; }
  }
  function bulkWithdraw(){
    var keys=Object.keys(ST.accBulk);
    if(!keys.length){ toast("Tick at least one entry","bad"); return; }
    var amt=0; keys.forEach(function(k){ amt+=ST.accBulk[k].amt; });
    confirmModal(
      "Return "+fmt(keys.length)+" entries to unpaid",
      '<p style="margin:0 0 10px">Take <b>'+fmt(keys.length)+' payment entr'+(keys.length===1?'y':'ies')+'</b> totalling <b>'+money(amt)+'</b> out of the payroll queue?</p>'+
      '<p class="note" style="margin:0">Each payment reference is removed, the workers go back to <b>Unpaid</b> and their reviews are cleared — correct the days if needed, then review and send again.</p>',
      "Return all to unpaid",
      function(){
        var rb=el("aw-return"); if(rb){ rb.disabled=true; rb.textContent="Returning…"; }
        var SIZE=40, i=0, done=0, rowsReset=0, errs=0;
        function step(){
          if(i>=keys.length){
            toast(fmt(done)+" returned to unpaid ("+fmt(rowsReset)+" day-rows reset)"+(errs?(" · "+errs+" skipped"):""), errs?"bad":"good");
            ST.accBulk={};
            loadAccounts(); refreshAccountsCount(); loadPayable();
            return;
          }
          var batch=keys.slice(i, i+SIZE); i+=SIZE;
          call({action:"pay_bulk_withdraw", names:batch.join(",")}, true).then(function(d){
            if(d.error){ errs+=batch.length; step(); return; }
            done+=(d.withdrawn||0); rowsReset+=(d.rows_reset||0); errs+=(d.errors||0);
            if(rb) rb.textContent="Returning… "+fmt(done)+"/"+fmt(keys.length);
            step();
          }).catch(function(){
            // a batch can fail on a lock clash; carry on so the run finishes
            // and the count at the end is the truth
            errs+=batch.length; step();
          });
        }
        step();
      }
    );
  }

  function withdrawRun(name, nm){
    confirmModal(
      "Return to unpaid",
      '<p style="margin:0 0 10px">Take <b>'+esc(nm)+'</b> ('+esc(name)+') out of the payroll queue?</p>'+
      '<p class="note" style="margin:0">The payment reference is removed, the worker goes back to <b>Unpaid</b> and their review is cleared — correct the days if needed, then review and send again.</p>',
      "Return to unpaid",
      function(){
        call({ action:"pay_run_withdraw", name:name }, true)
          .then(function(d){
            if(d.error){ toast(d.error,"bad"); return; }
            toast(esc(nm)+" returned to unpaid — redo review when ready","good");
            loadAccounts();
            refreshAccountsCount();
            loadPayable();
          })
          .catch(function(e){ toast("Could not return: "+e.message,"bad"); });
      }
    );
  }

  // ════════════════════════════════════════════════
  //  ISSUES — workers sent to payroll who got no payroll record
  //  (the throw that used to kill a whole bulk send is now guarded server-side;
  //  this tab is the only place that failure is visible)
  // ════════════════════════════════════════════════
  var ISQ = { farms:{}, data:null };

  function issRange(){
    return { from: el("is-from").value||"", to: el("is-to").value||"" };
  }
  function issFarmsCSV(){
    var k=Object.keys(ISQ.farms); return k.length?k.join(","):"";
  }
  function seedIssuesDefaults(force){
    // default the window to whatever the Pay workers tab is currently showing
    if(force || !el("is-from").value) el("is-from").value = el("pf-from").value||monthStartISO();
    if(force || !el("is-to").value)   el("is-to").value   = el("pf-to").value||todayISO();
  }
  function issWindow(){
    return { from: el("is-from").value||"", to: el("is-to").value||"", refresh: function(){ loadIssues(); } };
  }

  function loadIssues(){
    var box=el("issues-body");
    if(!box) return;
    var r=issRange();
    if(!r.from || !r.to){
      box.innerHTML='<div class="empty"><b>Pick a date range</b>Choose From and To dates, then Apply, to check for workers who were sent to payroll but got no payroll record.</div>';
      ISQ.data=null;
      updateIssBadge();
      return;
    }
    box.innerHTML='<div class="sk sk-row"></div><div class="sk sk-row"></div><div class="sk sk-row"></div>';
    var args={ action:"pay_issues", from_date:r.from, to_date:r.to };
    var fc=issFarmsCSV(); if(fc) args.farms=fc;
    call(args).then(function(d){
      if(d.error){ box.innerHTML='<div class="err">'+esc(d.error)+'</div>'; ISQ.data=null; updateIssBadge(); return; }
      ISQ.data=d;
      updateIssBadge();
      renderIssues();
    }).catch(function(e){
      box.innerHTML='<div class="err">Could not load issues: '+esc(e.message)+'</div>';
    });
  }

  function issFarmList(){
    var m={};
    ((ISQ.data&&ISQ.data.issues)||[]).forEach(function(w){
      var f=w.farm||"—";
      m[f]=(m[f]||0)+1;
    });
    return Object.keys(m).sort().map(function(f){ return {farm:f, n:m[f]}; });
  }

  function renderIssFarmChips(){
    var host=el("iss-farmchips"); if(!host) return;
    var list=issFarmList();
    if(!list.length){ host.innerHTML=""; return; }
    var h='<div class="fchip allchip'+(Object.keys(ISQ.farms).length?"":" on")+'" data-issfarm="">All farms</div>';
    list.forEach(function(f){
      var on=ISQ.farms[f.farm]?" on":"";
      h+='<div class="fchip'+on+'" data-issfarm="'+esc(f.farm)+'">'+esc(f.farm)+' <span class="fc-mini">'+fmt(f.n)+'</span></div>';
    });
    host.innerHTML=h;
    host.querySelectorAll(".fchip").forEach(function(chip){
      chip.onclick=function(){
        var farm=chip.getAttribute("data-issfarm");
        if(farm===""){ ISQ.farms={}; }
        else if(ISQ.farms[farm]){ delete ISQ.farms[farm]; }
        else { ISQ.farms[farm]=1; }
        loadIssues();
      };
    });
  }

  function issStatusTag(status){
    if(!status) return "";
    var bad=(status!=="Active");
    return '<span class="tag"'+(bad?' style="color:#b91c1c"':'')+'>'+esc(status)+'</span>';
  }

  // one blocked worker: everything needed to understand and fix the block —
  // the reasons/fixes pairing is the point of this card, not a footnote
  function issueCard(w){
    var reasons=w.reasons||[], fixes=w.fixes||[];
    var figs='<div class="rc-fig"><div class="rf-k">Amount</div><div class="rf-v">'+money(w.amount)+'</div></div>'+
      '<div class="rc-fig"><div class="rf-k">Days</div><div class="rf-v">'+fmt(w.days)+'</div></div>';
    if(w.date_of_joining) figs+='<div class="rc-fig"><div class="rf-k">Joined</div><div class="rf-v" style="font-size:13px">'+esc(dshort(w.date_of_joining))+'</div></div>';
    if(w.relieving_date)  figs+='<div class="rc-fig"><div class="rf-k">Relieved</div><div class="rf-v" style="font-size:13px;color:#b91c1c">'+esc(dshort(w.relieving_date))+'</div></div>';

    var rh='<div style="margin:0 16px 14px;border:1px solid #fde68a;background:var(--warn-wash);border-radius:12px;padding:12px 14px">'+
      '<div style="font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--warn);font-weight:700;margin-bottom:8px">Why this worker cannot be paid</div>'+
      '<ul style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:8px;font-size:12px">';
    reasons.forEach(function(rs,i){
      rh+='<li><b>'+esc(rs)+'</b>'+(fixes[i]?'<div style="color:var(--mute);font-weight:500;margin-top:2px">&rarr; '+esc(fixes[i])+'</div>':'')+'</li>';
    });
    if(fixes.length>reasons.length){
      fixes.slice(reasons.length).forEach(function(fx){ rh+='<li style="color:var(--mute)">&rarr; '+esc(fx)+'</li>'; });
    }
    rh+='</ul></div>';

    return '<div class="runcard">'+
      '<div class="rc-head">'+
        '<div style="flex:1"><div class="rc-title">'+esc(w.employee_name||w.employee)+'</div>'+
        '<div class="rc-sub">'+esc(w.employee)+' &middot; '+esc(w.farm||"—")+' &middot; '+
          esc(dshort(w.work_from))+' &rarr; '+esc(dshort(w.work_to))+'</div></div>'+
        issStatusTag(w.status)+
      '</div>'+
      '<div class="rc-figs">'+figs+'</div>'+
      rh+
      '<div class="rc-foot">'+
        '<button type="button" class="btn sm" data-issreview="'+esc(w.employee)+'">Review worker</button>'+
        '<button type="button" class="btn good sm" data-recheck="'+esc(w.employee)+'" data-nm="'+esc(w.employee_name||w.employee)+'">Mark solved</button>'+
      '</div>'+
    '</div>';
  }

  function renderIssues(){
    var box=el("issues-body");
    var d=ISQ.data||{};
    if(el("ik-considered"))  el("ik-considered").textContent=fmt(d.considered);
    if(el("ik-clear"))       el("ik-clear").textContent=fmt(d.clear);
    if(el("ik-blocked"))     el("ik-blocked").textContent=fmt(d.blocked);
    if(el("ik-blocked-amt")) el("ik-blocked-amt").textContent=money(d.blocked_amount);
    var pdEl=el("iss-paydate");
    if(pdEl) pdEl.textContent = d.pay_date ? ("checks run against pay date "+d.pay_date) : "";
    renderIssFarmChips();
    var issues=d.issues||[];
    if(!issues.length){
      var msg = d.considered ? "Every considered worker in this window can be paid cleanly." : "No confirmed, unpaid work in this window to check.";
      box.innerHTML='<div class="empty"><b>Nothing blocked</b>'+msg+'</div>';
      return;
    }
    var h='<div class="runlist">';
    issues.forEach(function(w){ h+=issueCard(w); });
    h+='</div>';
    box.innerHTML=h;
    wireIssueRows(box);
  }

  function wireIssueRows(box){
    box.querySelectorAll("[data-issreview]").forEach(function(b){
      b.onclick=function(){ openWorkerReview(b.getAttribute("data-issreview"), issWindow()); };
    });
    box.querySelectorAll("[data-recheck]").forEach(function(b){
      b.onclick=function(){
        var emp=b.getAttribute("data-recheck"), nm=b.getAttribute("data-nm")||emp;
        var payDate=(ISQ.data&&ISQ.data.pay_date)||"";
        var old=b.textContent;
        b.disabled=true; b.textContent="Checking…";
        call({ action:"pay_recheck", employee:emp, pay_date:payDate }).then(function(d){
          if(d.error){ toast(d.error,"bad"); b.disabled=false; b.textContent=old; return; }
          if(d.clear){
            toast(nm+" can be paid now — cleared","good");
          } else {
            // deliberate: the row is NOT removed here — only a full reload of the
            // authoritative pay_issues list decides whether a worker leaves this tab
            toast(nm+" is still blocked — "+((d.reasons||[])[0]||"see the reasons below"),"bad");
          }
          loadIssues();
        }).catch(function(e){
          toast("Could not recheck: "+e.message,"bad");
          b.disabled=false; b.textContent=old;
        });
      };
    });
  }

  function updateIssBadge(){
    var b=el("tab-iss-cnt");
    if(!b) return;
    var n=(ISQ.data&&ISQ.data.blocked)||0;
    if(n>0){ b.textContent=n; b.style.display="inline-block"; }
    else { b.style.display="none"; }
  }


  // ════════════════════════════════════════════════
  //  MY RUNS
  // ════════════════════════════════════════════════
  function loadMine(){
    var box=el("mine-body");
    box.innerHTML='<div class="sk sk-row"></div><div class="sk sk-row"></div>';
    call({ action:"pay_my" }).then(function(d){
      var rows=d.runs||[];
      if(!rows.length){
        box.innerHTML='<div class="empty"><b>Nothing here yet</b>Runs land here once payroll actually pays them &mdash; check Awaiting payroll for anything still pending.</div>';
        return;
      }
      var h='<div class="tablewrap"><div class="tablescroll"><table><thead><tr>'+
        '<th>Run</th><th>Title</th><th class="n">Workers</th><th class="n">Total</th><th class="c">Status</th><th>Date</th><th>Salary Slip</th></tr></thead><tbody>';
      rows.forEach(function(r){
        var slipCell=r.salary_slip
          ? '<a href="/app/salary-slip/'+encodeURIComponent(r.salary_slip)+'" target="_blank" class="m">'+esc(r.salary_slip)+'</a>'
          : '<span class="m" style="color:var(--mute)">'+(r.workflow_state==="Paid"?"—":"none")+'</span>';
        h+='<tr><td><span class="rowlink" data-view="'+esc(r.name)+'">'+esc(r.name)+'</span></td>'+
           '<td>'+esc(r.run_title||"—")+'</td>'+
           '<td class="n m">'+fmt(r.total_workers)+'</td>'+
           '<td class="n m">'+money(r.amount)+'</td>'+
           '<td class="c">'+stateTag(r.workflow_state)+'</td>'+
           '<td>'+esc(r.payroll_date||"")+'</td>'+
           '<td>'+slipCell+'</td></tr>';
      });
      h+='</tbody></table></div></div>';
      box.innerHTML=h;
      box.querySelectorAll("[data-view]").forEach(function(a){
        a.onclick=function(){ openRunDetail(a.getAttribute("data-view")); };
      });
    }).catch(function(e){
      box.innerHTML='<div class="err">Could not load your runs: '+esc(e.message)+'</div>';
    });
  }

  // ════════════════════════════════════════════════
  //  AUDIT  (confirmed actuals x assigner x payment)
  // ════════════════════════════════════════════════
  var AU = { view:"summary", summary:[], detail:[], totals:null, farms:{}, loaded:false, wired:false };

  function initAudit(){
    if(!AU.wired){
      // default range = current month-to-date
      if(!el("au-from").value) el("au-from").value = monthStartISO();
      if(!el("au-to").value) el("au-to").value = todayISO();
      el("au-apply").onclick = loadAudit;
      el("au-reset").onclick = function(){ el("au-from").value=monthStartISO(); el("au-to").value=todayISO(); AU.farms={}; loadAudit(); };
      el("au-print").onclick = printAudit;
      el("au-xlsx").onclick = exportAuditExcel;
      el("au-v-summary").onclick = function(){ setAuditView("summary"); };
      el("au-v-detail").onclick = function(){ setAuditView("detail"); };
      if(el("au-v-workers")) el("au-v-workers").onclick = function(){ setAuditView("workers"); };
      if(el("au-v-disc")) el("au-v-disc").onclick = function(){ setAuditView("disc"); };
      AU.wired = true;
    }
    setAuditViewButtons();
    if(!AU.loaded) loadAudit();
  }

  function setAuditView(v){ AU.view=v; setAuditViewButtons(); renderAudit(); }
  function setAuditViewButtons(){
    var s=el("au-v-summary"), d=el("au-v-detail"), w=el("au-v-workers"), x=el("au-v-disc");
    if(s) s.classList.toggle("pay", AU.view==="summary");
    if(d) d.classList.toggle("pay", AU.view==="detail");
    if(w) w.classList.toggle("pay", AU.view==="workers");
    if(x) x.classList.toggle("pay", AU.view==="disc");
  }

  function auFarmsCSV(){ var k=Object.keys(AU.farms); return k.length?k.join(","):""; }

  function loadAudit(){
    var box=el("audit-body");
    box.innerHTML='<div class="loading">Building audit&hellip;</div>';
    var r={from:el("au-from").value||"", to:el("au-to").value||""};
    call({action:"pay_audit", from_date:r.from, to_date:r.to, farms:auFarmsCSV()}).then(function(d){
      AU.summary=d.summary||[]; AU.detail=d.detail||[]; AU.totals=d.totals||null; AU.loaded=true;
      AU.disc=null;   // discrepancies reload with the new filters when that view opens
      // farm chip set from summary rows
      var fs={}; AU.summary.forEach(function(s){ if(s.farm) fs[s.farm]=1; });
      AU.allFarms=Object.keys(fs).sort();
      renderAuditKpis();
      renderAuditChips();
      renderAudit();
    }).catch(function(e){
      box.innerHTML='<div class="err">Could not build audit: '+esc(e.message)+'</div>';
    });
  }

  function renderAuditKpis(){
    var t=AU.totals; var wrap=el("au-kpis");
    if(!t){ wrap.style.display="none"; return; }
    wrap.style.display="";
    el("au-k-tasks").textContent=fmt(t.tasks);
    el("au-k-pay").textContent=fmt(t.total_pay);
    el("au-k-paid").textContent=fmt(t.paid);
    el("au-k-unpaid").textContent=fmt(t.unpaid);
  }

  function renderAuditChips(){
    var host=el("au-farmchips"); if(!host) return;
    var h='<div class="fchip allchip'+(Object.keys(AU.farms).length?"":" on")+'" data-farm="">All '+esc(TX("top_plural","Farms")).toLowerCase()+'</div>';
    (AU.allFarms||[]).forEach(function(f){
      h+='<div class="fchip'+(AU.farms[f]?" on":"")+'" data-farm="'+esc(f)+'">'+esc(f)+'</div>';
    });
    host.innerHTML=h;
    host.querySelectorAll(".fchip").forEach(function(c){
      c.onclick=function(){
        var f=c.getAttribute("data-farm");
        if(f===""){ AU.farms={}; }
        else if(AU.farms[f]){ delete AU.farms[f]; }
        else { AU.farms[f]=1; }
        loadAudit();
      };
    });
  }

  function payTag(s){
    var m={"Paid":"paid","Part paid":"submitted","In run (awaiting payroll)":"submitted","Unpaid":"unpaid","Partially sent":"submitted","Sent to payroll":"sent","Submitted":"sent"};
    var c=m[s]||"";
    return '<span class="tag '+c+'">'+esc(s||"")+'</span>';
  }

  function renderAudit(){
    var box=el("audit-body");
    if(!AU.loaded){ box.innerHTML='<div class="loading">Pick a date range and press Apply&hellip;</div>'; return; }
    if(AU.view==="summary") renderAuditSummary(box);
    else if(AU.view==="workers") renderAuditWorkers(box);
    else if(AU.view==="disc") renderAuditDisc(box);
    else renderAuditDetail(box);
  }

  // ════ AUDIT · DISCREPANCIES — every way money can leak, each row auditable ════
  function renderAuditDisc(box){
    if(!AU.disc){
      box.innerHTML='<div class="loading">Scanning for discrepancies&hellip;</div>';
      var r={from:el("au-from").value||"", to:el("au-to").value||""};
      call({action:"pay_discrepancies", from_date:r.from, to_date:r.to, farms:auFarmsCSV()}).then(function(d){
        if(d.error){ box.innerHTML='<div class="err">'+esc(d.error)+'</div>'; return; }
        AU.disc=d;
        renderAuditDisc(box);
      }).catch(function(e){ box.innerHTML='<div class="err">Could not scan: '+esc(e.message)+'</div>'; });
      return;
    }
    var d=AU.disc, checks=d.checks||[], win=d.window||{};
    var totalIssues=0; checks.forEach(function(c){ totalIssues+=c.count||0; });
    var h='<div class="filters" style="margin-bottom:12px;padding:8px 14px"><span class="hint">'+
      'Window <b>'+esc(win.from||"")+' &rarr; '+esc(win.to||"")+'</b> · '+fmt(d.scanned_rows)+' confirmed worker-day rows checked · '+
      '<b style="color:'+(totalIssues?'var(--bad)':'var(--good)')+'">'+fmt(totalIssues)+' findings</b>'+
      '</span><span style="flex:1"></span><span class="hint">Presence key: <b style="color:#0a7a43">in 06:42</b> check-in time · <b style="color:#0a7a43">P</b> marked present (no scan) · <b style="color:#b91c1c">absent</b> marked Absent · <b style="color:#a06000">?</b> no record either way. Click a worker to open their review sheet.</span></div>';
    checks.forEach(function(c,ci){
      var open = AU.discOpen!=null ? (AU.discOpen===c.key) : (ci===0 && c.count>0);
      var sev = c.count ? (c.key==="off_paid" ? "var(--warn, #a06000)" : "var(--bad, #b91c1c)") : "var(--good, #0a7a43)";
      if(c.disabled) sev="var(--mute, #8a8780)";
      var sub="";
      if(c.key==="absent_paid" && c.count){
        var wsc=(c.rows||[]).filter(function(r){ return r.scan_in; }).length;
        sub='<span class="hint"><b style="color:#0a7a43">'+fmt(wsc)+'</b> have a scan — attendance likely wrong · <b style="color:#b91c1c">'+fmt(c.count-wsc)+'</b> no scan — scrutinise the entry</span>';
      }
      h+='<div style="border:1px solid var(--line);border-radius:14px;margin-bottom:12px;overflow:hidden">'+
        '<div class="disc-head" data-disc="'+esc(c.key)+'" style="padding:12px 16px;background:var(--wash);display:flex;flex-wrap:wrap;gap:6px 16px;align-items:baseline;cursor:pointer">'+
          '<b style="font-size:13px">'+esc(c.title)+'</b>'+
          (c.disabled?'<span class="hint" style="color:var(--mute)">check turned off in Work Management Settings</span>':'<span class="m" style="font-weight:700;color:'+sev+'">'+fmt(c.count)+(c.count>=200?"+":"")+' row'+(c.count===1?"":"s")+'</span>')+
          (c.workers?'<span class="hint">'+fmt(c.workers)+' workers</span>':'')+
          (c.amount?'<span class="m" style="font-weight:600">'+money(c.amount)+(c.key==="no_pay"?" owed":"")+'</span>':'')+sub+
          '<span style="flex:1"></span><span class="hint">'+(open?"▾":"▸")+'</span>'+
        '</div>'+
        '<div style="padding:6px 16px 0;font-size:11px;color:var(--mute)">'+esc(c.about)+'</div>'+
        '<div class="disc-body" id="disc-'+esc(c.key)+'" style="display:'+(open?"block":"none")+';padding:10px 16px 14px">'+
        discTable(c)+'</div></div>';
    });
    box.innerHTML=h;
    box.querySelectorAll(".disc-head").forEach(function(hd){
      hd.onclick=function(){
        var k=hd.getAttribute("data-disc");
        AU.discOpen=(AU.discOpen===k)?"__none__":k;
        renderAuditDisc(box);
      };
    });
    box.querySelectorAll("[data-wraudit]").forEach(function(a){
      a.onclick=function(){ openWorkerReview(a.getAttribute("data-wraudit"), auditWindow()); };
    });
    var ri=el("disc-release");
    if(ri){
      ri.onclick=function(){
        confirmModal("Release inactive employees from assignments",
          '<p style="margin:0 0 10px">Mark every ex-employee\'s Active assignment rows as <b>Left</b> (dated today)?</p>'+
          '<p class="note" style="margin:0">Assignments are recounted and each gets a comment naming who was released and why. Recorded work and unpaid earnings are NOT touched — this only stops new quantities being entered against people who have left.</p>',
          "Release all",
          function(){
            ri.disabled=true; ri.textContent="Releasing…";
            var r={action:"pay_release_inactive", farms:auFarmsCSV()};
            function step(){
              call(r, true).then(function(d){
                if(d.error){ toast(d.error,"bad"); ri.disabled=false; return; }
                if(d.remaining>0){ ri.textContent="Releasing… "+d.remaining+" left"; step(); return; }
                toast("Released "+fmt(d.workers_found)+" ex-employees from "+fmt(d.assignments_touched||0)+"+ assignments","good");
                AU.disc=null; AU.loaded=false; loadAudit();
              }).catch(function(e){ toast("Release failed: "+e.message,"bad"); ri.disabled=false; });
            }
            step();
          }, "good");
      };
    }
    var dd=el("disc-dedup");
    if(dd){
      dd.onclick=function(){
        confirmModal("Zero duplicate day entries",
          '<p style="margin:0 0 10px">For every worker-day recorded twice, keep the copy in the <b>earliest document</b> and zero the re-entered ones?</p>'+
          '<p class="note" style="margin:0">Quantities and pay of the duplicates go to 0, documents are re-summed, an audit comment names every zeroed day and where the kept copy lives. Duplicate groups that are already paid are skipped for manual review.</p>',
          "Zero duplicates",
          function(){
            dd.disabled=true; dd.textContent="Repairing…";
            var r={action:"pay_fix_duplicates", from_date:el("au-from").value||"", to_date:el("au-to").value||"", farms:auFarmsCSV()};
            function step(){
              call(r, true).then(function(d){
                if(d.error){ toast(d.error,"bad"); dd.disabled=false; return; }
                if(d.remaining_groups>0){ dd.textContent="Repairing… "+d.remaining_groups+" left"; step(); return; }
                toast("Duplicates zeroed · "+money(d.excess_total)+" excess removed"+(d.skipped_paid_groups?(" · "+d.skipped_paid_groups+" paid group(s) skipped"):""),"good");
                AU.disc=null; AU.loaded=false; loadAudit();
              }).catch(function(e){ toast("Repair failed: "+e.message,"bad"); dd.disabled=false; });
            }
            step();
          }, "good");
      };
    }
    var rv=el("disc-revalue");
    if(rv){
      rv.onclick=function(){
        confirmModal("Revalue zero-pay rows",
          '<p style="margin:0 0 10px">Set each of these rows to <b>qty × the document rate</b> and restore payroll counting?</p>'+
          '<p class="note" style="margin:0">Only unpaid rows on CONFIRMED documents are touched; every document gets an audit comment and the workers return to Unpaid for review.</p>',
          "Revalue now",
          function(){
            rv.disabled=true; rv.textContent="Revaluing…";
            call({action:"pay_fix_unvalued", rownames:rv.getAttribute("data-rows")}, true).then(function(d){
              if(d.error){ toast(d.error,"bad"); rv.disabled=false; return; }
              toast(fmt(d.fixed_count)+" rows revalued · "+money(d.fixed_total)+((d.errors&&d.errors.length)?(" · "+d.errors.length+" skipped"):""),"good");
              AU.disc=null; AU.loaded=false; loadAudit();
            }).catch(function(e){ toast("Could not revalue: "+e.message,"bad"); rv.disabled=false; });
          }, "good");
      };
    }
  }

  // presence cell: check-in time / absent / ? — see the key at the top of the view
  function discPres(r){
    if(r.scan_in) return '<span style="color:#0a7a43;font-weight:700" title="biometric check-in time">in '+esc(r.scan_in)+'</span>';
    if((r.att_status||"")==="Absent") return '<span style="color:#b91c1c;font-weight:700" title="attendance marked Absent, no scan">absent</span>';
    if(r.att_status) return '<span style="color:#0a7a43;font-weight:700" title="attendance: '+esc(r.att_status)+', no scan time">P</span>';
    return '<span style="color:#a06000;font-weight:700" title="no scan and no attendance record — presence unknown">?</span>';
  }

  function discTable(c){
    var rows=c.rows||[];
    if(!rows.length) return '<div class="empty" style="padding:16px">Nothing found — clean.</div>';
    function wlink(r){
      return r.employee ? '<span class="rowlink" data-wraudit="'+esc(r.employee)+'">'+esc(r.employee_name||r.employee)+'</span>' : '—';
    }
    var h='<div class="tablescroll" style="max-height:380px"><table style="margin-top:0"><thead><tr>';
    var body='';
    if(c.key==="multi_farm_day"){
      h+='<th>Worker</th><th>Day</th><th>'+esc(TX("top_plural","Farms"))+'</th><th class="n">KES</th><th>Actuals docs</th>';
      rows.forEach(function(r){
        body+='<tr><td>'+wlink(r)+'</td><td class="m">'+esc(dshort(r.wdate))+'</td><td>'+esc(r.farms||"")+'</td>'+
          '<td class="n m">'+fmt(r.amount,2)+'</td><td class="m" style="font-size:10px">'+esc(r.actuals||"")+'</td></tr>';
      });
    } else if(c.key==="self_approved"){
      h+='<th>Actuals doc</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th>Entered by</th><th>HR appr.</th><th>GM appr.</th><th class="n">KES</th>';
      rows.forEach(function(r){
        body+='<tr><td class="m">'+esc(r.actuals)+'</td><td>'+esc(r.farm||"")+'</td><td>'+esc(taskName(r.task))+'</td>'+
          '<td>'+esc(shortUser(r.entered_by))+'</td><td>'+esc(shortUser(r.hr_approved_by)||"—")+'</td><td>'+esc(shortUser(r.gm_approved_by)||"—")+'</td>'+
          '<td class="n m">'+fmt(r.amount,2)+'</td></tr>';
      });
    } else if(c.key==="left_but_earning"){
      h+='<th>Worker</th><th>Day worked</th><th>Left on</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th class="n">KES</th><th>Doc</th>';
      rows.forEach(function(r){
        body+='<tr><td>'+wlink(r)+'</td><td class="m">'+esc(dshort(r.wdate))+'</td><td class="m" style="color:var(--bad)">'+esc(dshort(r.left_date))+'</td>'+
          '<td>'+esc(r.farm||"")+'</td><td>'+esc(taskName(r.task))+'</td><td class="n m">'+fmt(r.amount,2)+'</td><td class="m" style="font-size:10px">'+esc(r.actuals)+'</td></tr>';
      });
    } else if(c.key==="rate_mismatch"){
      h+='<th>Worker</th><th>Day</th><th>Task</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Expected</th><th class="n">Stored</th><th>Doc</th>';
      rows.forEach(function(r){
        body+='<tr><td>'+wlink(r)+'</td><td class="m">'+esc(dshort(r.wdate))+'</td><td>'+esc(taskName(r.task))+'</td>'+
          '<td class="n m">'+fmt(r.qty)+'</td><td class="n m">'+fmt(r.rate,2)+'</td><td class="n m">'+fmt(r.expected)+'</td>'+
          '<td class="n m" style="color:var(--bad);font-weight:700">'+fmt(r.amount,2)+'</td><td class="m" style="font-size:10px">'+esc(r.actuals)+'</td></tr>';
      });
    } else if(c.key==="inactive_assigned"){
      h+='<th>Worker</th><th>HR status</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th>Assignment</th><th>Period</th>';
      rows.forEach(function(r){
        body+='<tr><td>'+wlink(r)+'</td>'+
          '<td><span class="tag" style="color:var(--bad)">'+esc(r.emp_status||"Inactive")+'</span></td>'+
          '<td>'+esc(r.farm||"")+'</td><td>'+esc(taskName(r.task))+'</td>'+
          '<td class="m" style="font-size:10px">'+esc(r.assignment||"")+'</td>'+
          '<td class="m">'+esc(r.wdate||"")+'</td></tr>';
      });
    } else if(c.key==="dup_day"){
      h+='<th>Worker</th><th>Day</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th class="n">Copies</th><th class="n">Total KES</th><th class="n">Excess KES</th><th>Docs</th><th>Entered by</th>';
      rows.forEach(function(r){
        body+='<tr><td>'+wlink(r)+'</td><td class="m">'+esc(dshort(r.wdate))+'</td><td>'+esc(r.farm||"")+'</td><td>'+esc(taskName(r.task))+'</td>'+
          '<td class="n m" style="color:var(--bad);font-weight:700">'+fmt(r.copies)+'×</td>'+
          '<td class="n m">'+fmt(r.total_amt,2)+'</td>'+
          '<td class="n m" style="color:var(--bad);font-weight:700">'+fmt(r.amount,2)+'</td>'+
          '<td class="m" style="font-size:10px">'+esc(r.actuals||"")+'</td>'+
          '<td class="m" style="font-size:10px">'+esc(shortUser(r.entered_by||""))+'</td></tr>';
      });
    } else if(c.key==="no_pay"){
      h+='<th>Worker</th><th>Day</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Should be KES</th><th class="n">Stored</th><th>Doc</th>';
      rows.forEach(function(r){
        body+='<tr><td>'+wlink(r)+'</td><td class="m">'+esc(dshort(r.wdate))+'</td><td>'+esc(r.farm||"")+'</td><td>'+esc(taskName(r.task))+'</td>'+
          '<td class="n m">'+fmt(r.qty)+'</td><td class="n m">'+fmt(r.rate,2)+'</td>'+
          '<td class="n m" style="color:#0a7a43;font-weight:700">'+fmt(r.should_be,2)+'</td>'+
          '<td class="n m" style="color:var(--bad);font-weight:700">0</td>'+
          '<td class="m" style="font-size:10px">'+esc(r.actuals)+'</td></tr>';
      });
    } else {
      // presence-based checks: absent_paid / ghost_days / leave_paid / off_paid
      h+='<th>Worker</th><th>Day</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th class="n">Qty</th><th class="n">KES</th><th class="c">Presence</th>'+(c.key==="leave_paid"?'<th>Leave</th>':'')+'<th class="c">Paid</th><th>Doc</th>';
      rows.forEach(function(r){
        body+='<tr><td>'+wlink(r)+'</td><td class="m">'+esc(dshort(r.wdate))+'</td><td>'+esc(r.farm||"")+'</td><td>'+esc(taskName(r.task))+'</td>'+
          '<td class="n m">'+fmt(r.qty)+'</td><td class="n m">'+fmt(r.amount,2)+'</td>'+
          '<td class="c m">'+discPres(r)+'</td>'+
          (c.key==="leave_paid"?('<td>'+esc(r.leave_type||"")+'</td>'):'')+
          '<td class="c">'+payTag(r.paid?"Paid":"Unpaid")+'</td>'+
          '<td class="m" style="font-size:10px">'+esc(r.actuals)+'</td></tr>';
      });
    }
    h+='</tr></thead><tbody>'+body+'</tbody></table></div>';
    if(c.key==="inactive_assigned" && rows.length){
      h+='<div style="margin-top:10px"><button type="button" class="btn good sm" id="disc-release">Clean slate · release all '+fmt(c.count)+(c.count>=300?"+":"")+' from assignments</button>'+
         '<span class="hint" style="margin-left:10px">Marks every row Left (dated today), recounts the assignments and leaves a comment naming who was released. Their recorded work and pay are untouched. Future deactivations are covered by the auto-release checkbox in Settings.</span></div>';
    }
    if(c.key==="dup_day" && rows.length){
      var texc=0; rows.forEach(function(r){ texc+=(r.amount||0); });
      h+='<div style="margin-top:10px"><button type="button" class="btn good sm" id="disc-dedup">Zero the duplicates · keep first copy · '+money(texc)+'</button>'+
         '<span class="hint" style="margin-left:10px">Keeps the copy in the earliest document, zeroes the re-entered ones (qty and pay), re-sums the documents and leaves audit comments. Groups with a paid copy are skipped.</span></div>';
    }
    if(c.key==="no_pay"){
      var rns=rows.map(function(r){ return r.rowname; }).filter(Boolean);
      if(rns.length){
        var totS=0; rows.forEach(function(r){ totS+=(r.should_be||0); });
        h+='<div style="margin-top:10px"><button type="button" class="btn good sm" id="disc-revalue" data-rows="'+esc(rns.join(","))+'">Revalue '+fmt(rns.length)+' row'+(rns.length>1?'s':'')+' at doc rate · '+money(totS)+'</button>'+
           '<span class="hint" style="margin-left:10px">Sets pay to qty × rate, restores payroll counting, re-sums the documents and leaves an audit comment. Workers go back to Unpaid for review.</span></div>';
      }
    }
    if(c.count>=200) h+='<div class="note">Showing the first 200 rows — narrow the date range or '+esc(TX("top_singular","Farm")).toLowerCase()+' filter to see the rest.</div>';
    return h;
  }

  function renderAuditSummary(box){
    var rows=AU.summary||[];
    if(!rows.length){ box.innerHTML='<div class="empty">No confirmed actuals in this range.</div>'; return; }
    var h='<div class="tablewrap"><div class="tablescroll"><table id="au-table"><thead><tr>'+
      '<th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th>'+esc(TX("unit_singular","Block"))+'</th><th>Assignment</th>'+
      '<th class="n">Planned</th><th class="n">Assigned</th><th class="n">Qty</th><th class="n">Workers</th>'+
      '<th class="n">Total KES</th><th class="n">Paid KES</th><th class="n">Unpaid KES</th>'+
      '<th class="c">Status</th><th>Run</th><th>Entered by</th></tr></thead><tbody>';
    rows.forEach(function(s){
      h+='<tr>'+
        '<td>'+esc(s.farm)+'</td><td>'+esc(taskName(s.task))+'</td><td>'+esc(s.block||"—")+'</td>'+
        '<td>'+esc(s.assignment||"—")+'</td>'+
        '<td class="n m">'+fmt(s.planned_people)+'</td><td class="n m">'+fmt(s.assigned_count)+'</td>'+
        '<td class="n m">'+fmt(s.actual_qty)+'</td><td class="n m">'+fmt(s.workers)+'</td>'+
        '<td class="n m">'+fmt(s.total_pay,2)+'</td><td class="n m">'+fmt(s.paid_pay,2)+'</td><td class="n m">'+fmt(s.unpaid_pay,2)+'</td>'+
        '<td class="c">'+payTag(s.pay_status)+'</td><td>'+esc(s.run_refs||"—")+'</td><td>'+esc(s.entered_by||"—")+'</td>'+
        '</tr>';
    });
    var t=AU.totals||{};
    h+='</tbody><tfoot><tr><th colspan="6">TOTAL &middot; '+fmt(t.tasks)+' tasks</th>'+
       '<th class="n">'+fmt(t.qty)+'</th><th></th>'+
       '<th class="n">'+fmt(t.total_pay)+'</th><th class="n">'+fmt(t.paid)+'</th><th class="n">'+fmt(t.unpaid)+'</th>'+
       '<th colspan="3"></th></tr></tfoot>';
    h+='</table></div></div>';
    box.innerHTML=h;
  }

  function renderAuditDetail(box){
    var rows=AU.detail||[];
    if(!rows.length){ box.innerHTML='<div class="empty">No confirmed worker rows in this range.</div>'; return; }
    var h='<div class="tablewrap"><div class="tablescroll"><table id="au-table"><thead><tr>'+
      '<th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th>Assignment</th><th>Worker</th><th>ID</th><th>Type</th>'+
      '<th>Date</th><th class="n">Qty</th><th class="n">Amount KES</th><th class="c">Paid</th><th>Run</th></tr></thead><tbody>';
    rows.forEach(function(r){
      h+='<tr>'+
        '<td>'+esc(r.farm)+'</td><td>'+esc(taskName(r.task))+'</td><td>'+esc(r.assignment||"—")+'</td>'+
        '<td>'+esc(r.emp_name||r.emp)+'</td><td>'+esc(r.emp)+'</td><td>'+esc(r.emp_type||"—")+'</td>'+
        '<td>'+esc(r.wdate||"")+'</td><td class="n m">'+fmt(r.qty)+'</td><td class="n m">'+fmt(r.amount,2)+'</td>'+
        '<td class="c">'+payTag(r.pay_status)+'</td><td>'+esc(r.run_ref||"—")+'</td>'+
        '</tr>';
    });
    var t=AU.totals||{};
    h+='</tbody><tfoot><tr><th colspan="7">TOTAL &middot; '+fmt(t.worker_days)+' worker-days</th>'+
       '<th class="n">'+fmt(t.qty)+'</th><th class="n">'+fmt(t.total_pay)+'</th><th colspan="2"></th></tr></tfoot>';
    h+='</table></div></div>';
    box.innerHTML=h;
  }

  // ════════════════════════════════════════════════
  //  AUDIT · WORKERS  (one row per person — review & approve one at a time)
  // ════════════════════════════════════════════════
  function dshort(iso){
    if(!iso) return "";
    var dt=new Date(iso+"T00:00:00");
    if(isNaN(dt)) return iso;
    return dt.toLocaleDateString("en-GB",{weekday:"short",day:"2-digit",month:"short"});
  }
  function shortUser(u){
    if(!u) return "";
    return String(u).replace(/@.*$/,"");
  }

  function auditWorkerRollup(){
    var map={};
    (AU.detail||[]).forEach(function(r){
      var g=map[r.emp];
      if(!g){
        g={ emp:r.emp, nm:r.emp_name||r.emp, type:r.emp_type||"", farms:{}, tasks:{}, days:{},
            first:null, last:null, qty:0, amount:0, paid_amt:0, unpaid_amt:0,
            payable_amt:0, sent_amt:0, runs:{} };
        map[r.emp]=g;
      }
      if(r.farm) g.farms[r.farm]=1;
      if(r.task) g.tasks[r.task]=1;
      if(r.wdate){
        g.days[r.wdate]=1;
        if(!g.first||r.wdate<g.first) g.first=r.wdate;
        if(!g.last||r.wdate>g.last) g.last=r.wdate;
      }
      g.qty+=(r.qty||0);
      g.amount+=(r.amount||0);
      // a day-row's own pay_status already distinguishes never-sent from
      // sent-awaiting-payroll (see pay_audit's detail query) -- unpaid_amt keeps
      // the old "not yet paid, sent or not" total; payable_amt is what a Send
      // button here may actually still act on.
      if(r.pay_status==="Paid"){ g.paid_amt+=(r.amount||0); }
      else if(r.pay_status==="Sent to payroll"){
        g.unpaid_amt+=(r.amount||0); g.sent_amt+=(r.amount||0);
        if(!r.reviewed) g.unreviewed_amt=(g.unreviewed_amt||0)+(r.amount||0);
      }
      else if(r.in_payroll){
        g.unpaid_amt+=(r.amount||0); g.payable_amt+=(r.amount||0);
        if(!r.reviewed) g.unreviewed_amt=(g.unreviewed_amt||0)+(r.amount||0);
      }
      if(r.run_ref) g.runs[r.run_ref]=1;
    });
    var rows=Object.keys(map).map(function(k){
      var g=map[k];
      g.farm_list=Object.keys(g.farms).sort().join(", ");
      g.task_count=Object.keys(g.tasks).length;
      g.day_count=Object.keys(g.days).length;
      g.run_list=Object.keys(g.runs).sort().join(", ");
      if(g.amount>0 && g.paid_amt>=g.amount-0.001) g.status="Paid";
      else if(g.paid_amt>0) g.status="Part paid";
      else if(g.payable_amt>0.001 && g.sent_amt>0.001) g.status="Partially sent";
      else if(g.payable_amt<=0.001 && g.sent_amt>0.001) g.status="Sent to payroll";
      else g.status="Unpaid";
      return g;
    });
    rows.sort(function(a,b){ return b.payable_amt-a.payable_amt || b.amount-a.amount; });
    return rows;
  }

  function renderAuditWorkers(box){
    var rows=auditWorkerRollup();
    if(!rows.length){ box.innerHTML='<div class="empty">No confirmed worker rows in this range.</div>'; return; }
    var h='<div class="filters" style="margin-bottom:10px">'+
      '<input type="text" id="auw-q" placeholder="Search worker, ID or task&hellip;" style="min-width:230px;flex:0 1 auto">'+
      '<span class="hint" id="auw-count"></span><span style="flex:1"></span>'+
      '<span class="hint">Review each person, then approve &amp; send their pay for payroll processing &mdash; one at a time.</span></div>'+
      '<div id="auw-body"></div>';
    box.innerHTML=h;
    var q=el("auw-q");
    function paint(){
      var vq=(q.value||"").trim().toLowerCase();
      var flt=rows.filter(function(g){
        if(!vq) return true;
        return (g.nm+" "+g.emp+" "+g.farm_list+" "+Object.keys(g.tasks).map(taskName).join(" ")).toLowerCase().indexOf(vq)>-1;
      });
      el("auw-count").textContent=flt.length+" of "+rows.length+" workers";
      var t='<div class="tablewrap"><div class="tablescroll"><table><thead><tr>'+
        '<th>Worker</th><th>ID</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Period worked</th><th class="n">Tasks</th><th class="n">Days</th><th class="n">Qty</th>'+
        '<th class="n">Earned KES</th><th class="n">Paid KES</th><th class="n">Unpaid KES</th>'+
        '<th class="c">Status</th><th class="c">Actions</th></tr></thead><tbody>';
      var tq=0, te=0, tp=0, tu=0;
      flt.forEach(function(g){
        tq+=g.qty; te+=g.amount; tp+=g.paid_amt; tu+=g.payable_amt;
        var acts='<button type="button" class="btn sm" data-review="'+esc(g.emp)+'">Review</button>';
        if(ST.canSend && g.payable_amt>0.001 && (g.status==="Unpaid" || g.status==="Partially sent")){
          acts+=' <button type="button" class="btn good sm" data-approve="'+esc(g.emp)+'" data-nm="'+esc(g.nm)+'" data-amt="'+g.payable_amt+'">Send to payroll</button>';
        }
        t+='<tr><td><span class="rowlink" data-review="'+esc(g.emp)+'">'+esc(g.nm)+'</span></td>'+
          '<td class="m">'+esc(g.emp)+'</td><td>'+esc(g.farm_list)+'</td>'+
          '<td class="m">'+esc(dshort(g.first))+' &rarr; '+esc(dshort(g.last))+'</td>'+
          '<td class="n m">'+fmt(g.task_count)+'</td><td class="n m">'+fmt(g.day_count)+'</td><td class="n m">'+fmt(g.qty)+'</td>'+
          '<td class="n m">'+fmt(g.amount)+'</td><td class="n m">'+fmt(g.paid_amt)+'</td><td class="n m">'+fmt(g.payable_amt)+'</td>'+
          '<td class="c">'+payTag(g.status)+'</td><td class="c" style="white-space:nowrap">'+acts+'</td></tr>';
      });
      t+='</tbody><tfoot><tr><th colspan="6">TOTAL &middot; '+fmt(flt.length)+' workers</th>'+
         '<th class="n">'+fmt(tq)+'</th><th class="n">'+fmt(te,2)+'</th><th class="n">'+fmt(tp,2)+'</th><th class="n">'+fmt(tu,2)+'</th>'+
         '<th colspan="2"></th></tr></tfoot></table></div></div>';
      el("auw-body").innerHTML=t;
      el("auw-body").querySelectorAll("[data-review]").forEach(function(b){
        b.onclick=function(){ openWorkerAudit(b.getAttribute("data-review")); };
      });
      el("auw-body").querySelectorAll("[data-approve]").forEach(function(b){
        b.onclick=function(){
          approveWorker(b.getAttribute("data-approve"), b.getAttribute("data-nm"), parseFloat(b.getAttribute("data-amt"))||0, auditWindow());
        };
      });
    }
    q.oninput=paint;
    paint();
  }

  // ── one worker, in depth: every task, period, payment ──
  var WR={from:"",to:"",refresh:null};
  function auditWindow(){
    return { from:el("au-from").value||"", to:el("au-to").value||"",
             refresh:function(){ loadAudit(); refreshAccountsCount(); } };
  }
  function openWorkerAudit(emp){ openWorkerReview(emp, auditWindow()); }
  function openWorkerReview(emp, win, targetTab){
    WR=win||{from:"",to:"",refresh:null};
    WR.targetTab=targetTab||null;
    var m=el("pay-detail-modal");
    var card=m.querySelector(".modal-card");
    if(card) card.classList.add("xl");
    ["pd-approve","pd-review"].forEach(function(id){ var x=el(id); if(x){ x.style.display="none"; x.onclick=null; } });
    el("pd-name").firstChild.textContent="Worker review";
    el("pd-sub").textContent=emp;
    el("pd-body").innerHTML='<div class="loading">Building work history&hellip;</div>';
    m.classList.add("on");
    call({ action:"pay_worker_history", employee:emp, from_date:WR.from, to_date:WR.to })
      .then(function(d){
        if(d.error){ el("pd-body").innerHTML='<div class="err">'+esc(d.error)+'</div>'; return; }
        renderWorkerHistory(d);
      })
      .catch(function(e){ el("pd-body").innerHTML='<div class="err">Could not load worker history: '+esc(e.message)+'</div>'; });
  }

  function renderWorkerHistory(d){
    WR.data=d;
    var info=d.info||{}, k=d.kpi||{};
    el("pd-name").firstChild.textContent=info.employee_name||info.employee||"Worker";
    el("pd-sub").textContent=(info.employee||"")+" · "+(info.designation||info.employment_type||"")+
      (info.farm?" · "+lbl(info.farm):"");
    var tasks=d.tasks||[], daily=d.daily||[], runs=d.runs||[];
    // this worker's discrepancies, straight from the day-rows' evidence
    var ISS={absent:[],ghost:[],leave:[],off:[]};
    daily.forEach(function(r){
      if((r.att_status||"")==="Absent") ISS.absent.push(r);
      else if(!r.scan_in && !r.att_status) ISS.ghost.push(r);
      if(r.day_leave) ISS.leave.push(r);
      if(r.day_off) ISS.off.push(r);
    });
    var nIss=ISS.absent.length+ISS.ghost.length+ISS.leave.length+ISS.off.length;
    var byTask={};
    daily.forEach(function(r){
      var kk=(r.task||"")+"|"+(r.block||"")+"|"+(r.farm||"");
      if(!byTask[kk]) byTask[kk]=[];
      byTask[kk].push(r);
    });
    function peopleLine(t){
      var who=[];
      (t.assigned_by||[]).forEach(function(u){ who.push(["Assigned by",u]); });
      (t.fm_approved_by||[]).forEach(function(u){ who.push(["FM approved",u]); });
      (t.entered_by||[]).forEach(function(u){ who.push(["Captured by",u]); });
      (t.hr_approved_by||[]).forEach(function(u){ who.push(["HR approved",u]); });
      (t.gm_approved_by||[]).forEach(function(u){ who.push(["GM approved",u]); });
      return who;
    }

    // ── header: internal tabs ──
    var h='<div class="farmchips" id="wr-tabs" style="margin:0 0 16px">'+
      '<div class="fchip on" data-wrtab="wr-overview">Overview</div>'+
      '<div class="fchip" data-wrtab="wr-work">Work &amp; days</div>'+
      '<div class="fchip" data-wrtab="wr-pay">Payments</div>'+
      '<div class="fchip" data-wrtab="wr-disc">Discrepancies'+(nIss?'&nbsp;<b style="color:#b91c1c">&#9873; '+nIss+'</b>':'')+'</div>'+
      '<span style="flex:1"></span>'+
      '<div class="fchip" id="wr-excel" title="Download this review as an Excel workbook — one table per task with its day rows">&#8681; Download Excel</div>'+
    '</div>';

    // ════ TAB 1 · OVERVIEW ════
    h+='<div class="wr-sec" id="wr-overview">';
    h+='<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px 22px;padding:12px 16px;border:1px solid var(--line);border-radius:12px;background:var(--wash);margin-bottom:14px;font-size:12px">'+
      '<div><div style="font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);font-weight:600">Worker</div><b>'+esc(info.employee_name||"—")+'</b><div style="color:var(--mute)" class="m">'+esc(info.employee||"")+'</div></div>'+
      '<div><div style="font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);font-weight:600">Designation</div><b>'+esc(info.designation||"—")+'</b><div style="color:var(--mute)">'+esc(info.employment_type||"")+'</div></div>'+
      '<div><div style="font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);font-weight:600">'+esc(TX("top_singular","Farm"))+'</div><b>'+esc(lbl(info.farm)||"—")+'</b><div style="color:var(--mute)">'+esc(info.status||"")+'</div></div>'+
      '<div><div style="font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);font-weight:600">Joined</div><b>'+esc(dshort(info.date_of_joining)||"—")+'</b></div>'+
      '<div><div style="font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);font-weight:600">Worked this window</div><b>'+esc(dshort(k.first_day))+' &rarr; '+esc(dshort(k.last_day))+'</b><div style="color:var(--mute)">'+fmt(k.days)+' days</div></div>'+
    '</div>';
    h+='<div class="kpis" style="grid-template-columns:repeat(auto-fit,minmax(130px,1fr))">'+
      '<div class="kpi" style="--kc:var(--pay)"><div class="k">Earned</div><div class="v">'+fmt(k.earned,2)+'</div><div class="u">KES · window</div></div>'+
      '<div class="kpi" style="--kc:var(--good)"><div class="k">Paid</div><div class="v">'+fmt(k.paid_amt,2)+'</div><div class="u">KES</div></div>'+
      '<div class="kpi" style="--kc:var(--warn)"><div class="k">Unpaid</div><div class="v">'+fmt(k.payable_amt,2)+'</div><div class="u">KES · payable</div></div>'+
      '<div class="kpi" style="--kc:var(--blue)"><div class="k">Days</div><div class="v">'+fmt(k.days)+'</div><div class="u">worked</div></div>'+
      '<div class="kpi"><div class="k">Tasks</div><div class="v">'+fmt(tasks.length)+'</div><div class="u">'+fmt(k.qty)+' units total</div></div>'+
      '<div class="kpi"><div class="k">Avg / day</div><div class="v">'+fmt(k.avg_per_day)+'</div><div class="u">KES</div></div>'+
    '</div>';
    h+='<div class="sech" style="margin-top:16px">Tasks in this window <span class="hint">totals per task — open Work &amp; days for the day-by-day record</span></div>';
    if(!tasks.length){ h+='<div class="empty">No confirmed work in this window.</div>'; }
    else{
      h+='<div class="tablewrap"><table><thead><tr>'+
        '<th>Task</th><th>'+esc(TX("unit_singular","Block"))+'</th><th>Standard</th><th>Period worked</th><th class="n">Days</th><th class="n">Qty</th>'+
        '<th class="n">Rate</th><th class="n">Amount KES</th><th class="n">Unpaid</th><th class="c">Status</th></tr></thead><tbody>';
      tasks.forEach(function(t){
        h+='<tr><td><b>'+esc(taskName(t.task)||"—")+'</b></td><td>'+esc(lbl(t.block)||"—")+'</td>'+
          '<td class="m">'+esc(t.standard||"—")+'</td>'+
          '<td class="m">'+esc(dshort(t.work_from))+' &rarr; '+esc(dshort(t.work_to))+'</td>'+
          '<td class="n m">'+fmt(t.days)+'</td><td class="n m">'+fmt(t.qty)+'</td><td class="n m">'+fmt(t.rate,2)+'</td>'+
          '<td class="n m">'+fmt(t.amount,2)+'</td><td class="n m">'+fmt(t.payable_amt,2)+'</td>'+
          '<td class="c">'+payTag(t.pay_status)+'</td></tr>';
      });
      h+='</tbody><tfoot><tr><th colspan="4">TOTAL</th><th class="n">'+fmt(k.days)+'</th><th class="n">'+fmt(k.qty)+'</th><th></th>'+
         '<th class="n">'+fmt(k.earned,2)+'</th><th class="n">'+fmt(k.payable_amt,2)+'</th><th></th></tr></tfoot></table></div>';
    }
    // people involved (union)
    var seenWho={}, whoAll=[];
    tasks.forEach(function(t){
      peopleLine(t).forEach(function(w){
        var kk=w[0]+"|"+w[1];
        if(!seenWho[kk]){ seenWho[kk]=1; whoAll.push(w); }
      });
    });
    if(whoAll.length){
      h+='<div class="sech" style="margin-top:16px">Assigners &amp; approvers</div><div class="farmchips" style="margin-top:6px">';
      whoAll.forEach(function(w){
        h+='<div class="fchip" style="cursor:default"><span style="color:var(--mute)">'+esc(w[0])+':</span>&nbsp;'+esc(shortUser(w[1]))+'</div>';
      });
      h+='</div>';
    }
    h+='</div>';

    // ════ TAB 2 · WORK & DAYS ════
    h+='<div class="wr-sec" id="wr-work" style="display:none">';
    h+='<div class="hint" style="margin-bottom:12px">One card per task. Under it, every day this worker’s output was recorded in Actuals — a day-row means “this person did this quantity on this date”. Unpaid days can be corrected with <b>Edit</b>: pay recomputes at the row’s rate and the worker goes back to “Unpaid” for re-review.</div>';
    if(!tasks.length){ h+='<div class="empty">No confirmed work in this window.</div>'; }
    tasks.forEach(function(t){
      var kk=(t.task||"")+"|"+(t.block||"")+"|"+(t.farm||"");
      var rows=(byTask[kk]||[]).slice().sort(function(a,b){ return (a.wdate||"")<(b.wdate||"")?-1:1; });
      var cardFlagged=0;
      rows.forEach(function(r){ if((r.att_status||"")==="Absent"||(!r.scan_in&&!r.att_status)||r.day_leave||r.day_off) cardFlagged++; });
      var who=peopleLine(t).map(function(w){ return w[0]+" "+shortUser(w[1]); });
      h+='<div style="border:1px solid var(--line);border-radius:14px;margin-bottom:14px;overflow:hidden">'+
        '<div style="padding:12px 16px;background:var(--wash);display:flex;flex-wrap:wrap;gap:6px 18px;align-items:baseline">'+
          '<div style="font-weight:600;font-size:13px">'+esc(taskName(t.task)||"—")+' <span style="color:var(--mute);font-weight:500">· '+esc(lbl(t.block)||"—")+' · '+esc(lbl(t.farm)||"")+'</span>'+(cardFlagged?' <span title="'+cardFlagged+' flagged day'+(cardFlagged>1?'s':'')+' — see the Discrepancies tab" style="color:#b91c1c;font-weight:700;font-size:11px">&#9873;'+cardFlagged+'</span>':'')+'</div>'+
          '<span style="flex:1"></span>'+
          '<span class="m" style="font-weight:600">'+money(t.amount)+'</span>'+payTag(t.pay_status)+
        '</div>'+
        '<div style="padding:8px 16px;border-top:1px solid var(--faint);font-size:11px;color:var(--mute);display:flex;flex-wrap:wrap;gap:4px 18px">'+
          '<span><b style="color:var(--ink)">Task period:</b> '+esc(dshort(t.plan_from)||dshort(t.work_from))+' &rarr; '+esc(dshort(t.plan_to)||dshort(t.work_to))+'</span>'+
          '<span><b style="color:var(--ink)">Worked:</b> '+esc(dshort(t.work_from))+' &rarr; '+esc(dshort(t.work_to))+' ('+fmt(t.days)+' day'+(t.days===1?'':'s')+')</span>'+
          (t.standard?'<span><b style="color:var(--ink)">Standard:</b> '+esc(t.standard)+'</span>':'')+
          ((t.assignments&&t.assignments.length)?'<span><b style="color:var(--ink)">Assignment'+(t.assignments.length>1?'s':'')+':</b> '+esc(t.assignments.join(", "))+'</span>':'')+
          ((t.runs&&t.runs.length)?'<span><b style="color:var(--ink)">Run'+(t.runs.length>1?'s':'')+':</b> '+esc(t.runs.join(", "))+'</span>':'')+
        '</div>'+
        (who.length?'<div style="padding:0 16px 8px;font-size:11px;color:var(--mute)">'+esc(who.join("  ·  "))+'</div>':'')+
        '<div class="tablescroll" style="max-height:320px"><table style="margin-top:0"><thead><tr>'+
          '<th>Day worked</th><th class="c">Presence</th><th class="n">Qty done</th><th class="n">Rate</th><th class="n">Pay KES</th><th class="c">Paid</th><th>Run</th></tr></thead><tbody>';
      rows.forEach(function(r){
        var rowFlag=((r.att_status||"")==="Absent"||(!r.scan_in&&!r.att_status)||r.day_leave||r.day_off);
        var qtyCell = r.editable
          ? '<input type="number" min="0" step="any" class="wrq" data-row="'+esc(r.rowname||"")+'" data-orig="'+(r.qty||0)+'" data-rate="'+(r.rate||0)+'" value="'+(r.qty||0)+'" style="width:86px;font-family:inherit;font-size:12px;border:1px solid var(--line);border-radius:8px;padding:4px 8px;text-align:right;background:rgba(255,255,255,.7)">'
          : fmt(r.qty);
        h+='<tr'+(rowFlag?' style="background:rgba(185,28,28,.045)"':'')+'><td class="m">'+esc(dshort(r.wdate))+(r.day_leave?' <span style="color:#7c3aed;font-size:9px;font-weight:700" title="approved leave this day">'+esc(r.day_leave)+'</span>':'')+(r.day_off?' <span style="color:#a06000;font-size:9px;font-weight:700" title="weekly off / holiday">off day</span>':'')+'</td>'+
          '<td class="c">'+presenceTag(r)+'</td>'+
          '<td class="n m" data-qcell>'+qtyCell+'</td><td class="n m">'+fmt(r.rate,2)+'</td><td class="n m" data-amt-for="'+esc(r.rowname||"")+'">'+fmt(r.amount,2)+'</td>'+
          '<td class="c">'+(r.in_payroll? payTag(r.paid?"Paid":"Unpaid") : '<span class="tag">Not in payroll</span>')+'</td>'+
          '<td class="m">'+esc(r.run_ref||"—")+'</td></tr>';
      });
      h+='</tbody><tfoot><tr><th>'+fmt(t.days)+' days</th><th></th>'+
         '<th class="n">'+fmt(t.qty)+'</th><th class="n">'+fmt(t.rate,2)+' avg</th><th class="n">'+fmt(t.amount,2)+'</th>'+
         '<th class="c" colspan="2">'+(t.payable_amt>0.001? fmt(t.payable_amt,2)+' unpaid'
            : t.pay_status==="Paid" ? 'fully paid'
            : t.sent_amt>0.001 ? 'sent, awaiting payroll'
            : 'fully paid')+'</th></tr></tfoot></table></div>'+
      '</div>';
    });
    if(tasks.length){
      h+='<div id="wr-bulkbar" style="position:sticky;bottom:0;display:none;align-items:center;gap:12px;padding:10px 14px;background:rgba(250,250,246,.95);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);border:1px solid var(--line);border-radius:12px;margin-top:6px">'+
        '<span class="hint" id="wr-chg" style="font-weight:600;color:var(--ink)"></span><span style="flex:1"></span>'+
        '<button type="button" class="btn sm" id="wr-undoall">Undo</button>'+
        '<button type="button" class="btn good sm" id="wr-saveall">Save changes</button></div>';
    }
    h+='</div>';

    // ════ TAB 3 · PAYMENTS ════
    h+='<div class="wr-sec" id="wr-pay" style="display:none">';
    h+='<div class="kpis" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">'+
      '<div class="kpi" style="--kc:var(--warn)"><div class="k">Payable now</div><div class="v">'+fmt(k.payable_amt,2)+'</div><div class="u">KES · confirmed, unpaid</div></div>'+
      '<div class="kpi" style="--kc:var(--good)"><div class="k">Paid to date</div><div class="v">'+fmt(k.paid_amt,2)+'</div><div class="u">KES · this window</div></div>'+
      '<div class="kpi"><div class="k">Runs</div><div class="v">'+fmt(runs.length)+'</div><div class="u">payment runs</div></div>'+
    '</div>';
    if((k.sent_amt||0)>0.001){
      h+='<div class="hint" style="margin-top:10px">'+money(k.sent_amt)+' of this window has already been sent to payroll and is awaiting a Salary Slip &mdash; not counted in Payable now.</div>';
    }
    if(k.payable_amt>0.001){
      h+='<div class="banner info" style="margin-top:14px"><b>Ready to pay.</b> “Approve &amp; send to payroll” below raises an Additional Salary for this worker alone ('+money(k.payable_amt)+') &mdash; Paid once payroll submits the Salary Slip.</div>';
    }
    h+='<div class="sech" style="margin-top:16px">Payment runs including this worker</div>';
    if(!runs.length){ h+='<div class="empty">Not included in any payment run yet.</div>'; }
    else{
      h+='<div class="tablewrap"><table><thead><tr>'+
        '<th>Run</th><th>Title</th><th>Date</th><th class="n">Days</th><th class="n">Amount</th><th class="c">Status</th></tr></thead><tbody>';
      runs.forEach(function(r){
        h+='<tr><td><span class="rowlink" data-run="'+esc(r.run)+'">'+esc(r.run)+'</span></td>'+
          '<td>'+esc(r.title||"—")+'</td><td class="m">'+esc(dshort(r.date))+'</td>'+
          '<td class="n m">'+fmt(r.days)+'</td><td class="n m">'+fmt(r.amount,2)+'</td>'+
          '<td class="c">'+stateTag(r.state)+'</td></tr>';
      });
      h+='</tbody></table></div>';
    }
    h+='</div>';

    // ════ TAB 4 · DISCREPANCIES ════
    h+='<div class="wr-sec" id="wr-disc" style="display:none">';
    if(!nIss){
      h+='<div class="empty"><b>Clean.</b> No attendance conflicts on any of this worker\'s day-rows in this window.</div>';
    } else {
      h+='<div class="hint" style="margin-bottom:12px">Day-rows whose pay conflicts with this worker\'s attendance evidence. Presence key: <b style="color:#0a7a43">in 06:42</b> check-in time · <b style="color:#0a7a43">P</b> marked present (no scan) · <b style="color:#b91c1c">absent</b> marked Absent · <b style="color:#a06000">?</b> no record either way. Fix the day with <b>Edit</b> in Work &amp; days, or override knowingly — every send to payroll is logged.</div>';
      var wsc2=ISS.absent.filter(function(r){ return r.scan_in; }).length;
      var groups=[
        {k:"absent", title:"Recorded on marked-Absent days", about:"Submitted attendance says Absent, yet work is recorded. "+(wsc2?wsc2+" of these days HAVE a scan — the attendance record itself is probably wrong; ask HR to correct it.":"No scans on these days — scrutinise the entries."), rows:ISS.absent},
        {k:"ghost", title:"No presence evidence at all", about:"No scan and no attendance record of any kind on the day.", rows:ISS.ghost},
        {k:"leave", title:"Earning while on approved leave", about:"The day falls inside an approved leave application — possible double payment.", rows:ISS.leave},
        {k:"off", title:"Work on off days / holidays", about:"The day is on this worker\'s holiday list. Fine if deliberate overtime.", rows:ISS.off}
      ];
      groups.forEach(function(g){
        if(!g.rows.length) return;
        var gamt=0; g.rows.forEach(function(r){ gamt+=(r.amount||0); });
        h+='<div style="border:1px solid var(--line);border-radius:14px;margin-bottom:12px;overflow:hidden">'+
          '<div style="padding:11px 16px;background:var(--wash);display:flex;flex-wrap:wrap;gap:6px 16px;align-items:baseline">'+
            '<b style="font-size:12.5px;color:#b91c1c">&#9873; '+esc(g.title)+'</b>'+
            '<span class="m" style="font-weight:700">'+fmt(g.rows.length)+' day-row'+(g.rows.length>1?'s':'')+'</span>'+
            '<span class="m" style="font-weight:600">'+money(gamt)+'</span></div>'+
          '<div style="padding:6px 16px 0;font-size:11px;color:var(--mute)">'+esc(g.about)+'</div>'+
          '<div class="tablescroll" style="max-height:260px;padding:8px 16px 12px"><table style="margin-top:0"><thead><tr>'+
          '<th>Day</th><th>Task</th><th class="n">Qty</th><th class="n">Pay KES</th><th class="c">Presence</th>'+(g.k==="leave"?'<th>Leave</th>':'')+'<th class="c">Paid</th><th>Doc</th></tr></thead><tbody>';
        g.rows.forEach(function(r){
          h+='<tr><td class="m">'+esc(dshort(r.wdate))+'</td><td>'+esc(taskName(r.task))+'</td>'+
            '<td class="n m">'+fmt(r.qty)+'</td><td class="n m">'+fmt(r.amount,2)+'</td>'+
            '<td class="c m">'+discPres(r)+'</td>'+
            (g.k==="leave"?('<td>'+esc(r.day_leave||"")+'</td>'):'')+
            '<td class="c">'+payTag(r.paid?"Paid":"Unpaid")+'</td>'+
            '<td class="m" style="font-size:10px">'+esc(r.actuals||"")+'</td></tr>';
        });
        h+='</tbody></table></div></div>';
      });
    }
    h+='</div>';

    el("pd-body").innerHTML=h;
    // tab wiring
    var tabs=el("wr-tabs");
    tabs.querySelectorAll(".fchip").forEach(function(c){
      c.onclick=function(){
        tabs.querySelectorAll(".fchip").forEach(function(x){ x.classList.remove("on"); });
        c.classList.add("on");
        var target=c.getAttribute("data-wrtab");
        el("pd-body").querySelectorAll(".wr-sec").forEach(function(sec){
          sec.style.display=(sec.id===target)?"":"none";
        });
      };
    });
    el("pd-body").querySelectorAll("[data-run]").forEach(function(a){
      a.onclick=function(){ openRunDetail(a.getAttribute("data-run")); };
    });
    var xb=el("wr-excel");
    if(xb){ xb.onclick=function(){ exportWorkerExcel(xb); }; }
    // ── bulk day editing: type into any Qty box, one Save at the bottom ──
    function wrChanged(){
      var out=[];
      el("pd-body").querySelectorAll("input.wrq").forEach(function(inp){
        var v=parseFloat(inp.value);
        var o=parseFloat(inp.getAttribute("data-orig"));
        if(!isNaN(v) && v>=0 && Math.abs(v-o)>0.0001) out.push({row:inp.getAttribute("data-row"), qty:v});
      });
      return out;
    }
    function wrSync(){
      var ch=wrChanged();
      var bar=el("wr-bulkbar"); if(!bar) return;
      bar.style.display=ch.length?"flex":"none";
      var amt=0;
      el("pd-body").querySelectorAll("input.wrq").forEach(function(inp){
        var v=parseFloat(inp.value), o=parseFloat(inp.getAttribute("data-orig")), rt=parseFloat(inp.getAttribute("data-rate"))||0;
        var cell=el("pd-body").querySelector('[data-amt-for="'+inp.getAttribute("data-row")+'"]');
        if(cell && !isNaN(v) && Math.abs(v-o)>0.0001){ cell.innerHTML='<b style="color:#a06000">'+fmt(v*rt,2)+'</b>'; amt+=v*rt; }
        else if(cell && !isNaN(v)){ cell.textContent=fmt(v*rt,2); }
      });
      if(ch.length) el("wr-chg").textContent=fmt(ch.length)+" day"+(ch.length>1?"s":"")+" changed — pay recomputes at each row's rate";
    }
    el("pd-body").querySelectorAll("input.wrq").forEach(function(inp){ inp.oninput=wrSync; });
    var ua=el("wr-undoall");
    if(ua){ ua.onclick=function(){ el("pd-body").querySelectorAll("input.wrq").forEach(function(inp){ inp.value=inp.getAttribute("data-orig"); }); wrSync(); }; }
    var sa=el("wr-saveall");
    if(sa){
      sa.onclick=function(){
        var ch=wrChanged();
        if(!ch.length){ toast("Nothing changed","bad"); return; }
        sa.disabled=true; sa.textContent="Saving…";
        call({action:"pay_worker_edit_days", employee:info.employee,
              rows:ch.map(function(c){ return c.row+"~"+c.qty; }).join("|")}, true)
          .then(function(d){
            sa.disabled=false; sa.textContent="Save changes";
            if(d.error){ toast(d.error,"bad"); return; }
            var errs=(d.errors||[]);
            toast(fmt(d.updated)+" day"+(d.updated===1?"":"s")+" corrected"+(errs.length?(" · "+errs.length+" skipped: "+errs.slice(0,2).map(function(e){ return e.error; }).join("; ")):""), errs.length?"bad":"good");
            openWorkerReview(info.employee, WR);
            if(WR.refresh) WR.refresh();
          })
          .catch(function(e){ sa.disabled=false; sa.textContent="Save changes"; toast("Could not save: "+e.message,"bad"); });
      };
    }
    if(WR.targetTab){
      var tt=tabs.querySelector('.fchip[data-wrtab="'+WR.targetTab+'"]');
      if(tt) tt.onclick ? tt.onclick() : tt.click();
      WR.targetTab=null;
    }
    wireDayEdits(el("pd-body"), info);
    // footer: review first, then approve — one worker at a time
    var ap=el("pd-approve"), rv=el("pd-review");
    var unpaid=k.payable_amt||0;
    if(rv){ rv.style.display="none"; rv.onclick=null; }   // review step removed — send directly
    if(ap){
      if(unpaid>0.001){
        ap.style.display="";
        ap.textContent="Submit & send "+money(unpaid)+" to payroll";
        ap.onclick=function(){
          approveWorker(info.employee, info.employee_name||info.employee, unpaid, WR);
        };
      } else {
        ap.style.display="none"; ap.onclick=null;
      }
    }
  }

  // presence evidence for one day-row: P (scan/manual), A (marked Absent —
  // yet work is recorded, worth a second look), ? (no record either way)
  function presenceTag(r){
    if(r.scan_in) return '<span style="color:#0a7a43;font-weight:700" title="scanned in at '+esc(r.scan_in)+'">P · '+esc(r.scan_in)+'</span>';
    if((r.att_status||"")==="Absent") return '<span style="color:#b91c1c;font-weight:700" title="marked Absent this day — yet work is recorded; review before paying">A · absent</span>';
    if(r.att_status) return '<span style="color:#0a7a43;font-weight:700" title="attendance: '+esc(r.att_status)+'">P</span>';
    return '<span style="color:#a06000;font-weight:700" title="no scan and no attendance record — presence unknown">?</span>';
  }

  function wireDayEdits(scope, info){
    scope.querySelectorAll("[data-editday]").forEach(function(b){
      b.onclick=function(){
        var tr=b.closest("tr");
        if(!tr||tr.classList.contains("editing")) return;
        tr.classList.add("editing");
        var qtyCell=tr.querySelector("[data-qcell]");
        var oldHtml=qtyCell.innerHTML;
        var cur=parseFloat(b.getAttribute("data-qty"))||0;
        qtyCell.innerHTML='<input type="number" step="any" min="0" value="'+cur+'" style="width:92px;font-family:inherit;font-size:12px;border:1px solid var(--line);border-radius:8px;padding:5px 8px;text-align:right">';
        var inp=qtyCell.querySelector("input"); inp.focus(); inp.select();
        b.style.display="none";
        var host=b.parentElement;
        var sv=document.createElement("button"); sv.type="button"; sv.className="btn good sm"; sv.textContent="Save";
        var cx=document.createElement("button"); cx.type="button"; cx.className="btn sm"; cx.textContent="Cancel"; cx.style.marginLeft="4px";
        host.appendChild(sv); host.appendChild(cx);
        function done(){ tr.classList.remove("editing"); sv.remove(); cx.remove(); b.style.display=""; }
        cx.onclick=function(){ qtyCell.innerHTML=oldHtml; done(); };
        inp.onkeydown=function(ev){ if(ev.key==="Enter") sv.click(); if(ev.key==="Escape") cx.click(); };
        sv.onclick=function(){
          var nq=parseFloat(inp.value);
          if(isNaN(nq)||nq<0){ toast("Enter a valid quantity","bad"); return; }
          sv.disabled=true;
          call({ action:"pay_worker_edit_day", employee:info.employee,
                 rowname:b.getAttribute("data-row"), qty:nq }, true)
            .then(function(d){
              if(d.error){ toast(d.error,"bad"); sv.disabled=false; return; }
              toast("Corrected: "+fmt(nq)+" × "+fmt(d.rate,2)+" = "+money(d.amount),"good");
              openWorkerReview(info.employee, WR);
              if(WR.refresh) WR.refresh();
            })
            .catch(function(e){ toast("Could not save: "+e.message,"bad"); sv.disabled=false; });
        };
      };
    });
  }

  function approveWorker(emp, nm, amount, win){
    win=win||auditWindow();
    // Workers are paid weekly, so ask the server which COMPLETED pay weeks the
    // unpaid work falls in before committing to anything — one payment per week.
    call({ action:"pay_worker_submit", employee:emp, from_date:win.from||"", to_date:win.to||"", days:win.days||"", preview:1 }, true)
      .then(function(p){
        if(p.error){ toast(p.error,"bad"); return; }
        var ready=p.weeks_ready||[], held=p.weeks_held||[];
        if(!ready.length){
          toast(held.length
            ? ("Nothing to send yet — "+esc(nm)+"’s only unpaid work is in the week still in progress ("+held[0].week_from+" → "+held[0].week_to+")")
            : ("No completed pay week to send for "+esc(nm)), "bad");
          return;
        }
        var tot=0; ready.forEach(function(w){ tot+=w.amount||0; });
        var body='<p style="margin:0 0 10px">Send <b>'+esc(nm)+'</b>&rsquo;s unpaid confirmed earnings for payroll processing as <b>'+
          ready.length+' weekly payment'+(ready.length>1?'s':'')+'</b>, totalling <b>'+money(tot)+'</b>?</p>'+
          '<table style="width:100%;margin:0 0 10px"><thead><tr><th>Pay week</th><th class="n">Days</th><th class="n">Amount</th></tr></thead><tbody>';
        ready.forEach(function(w){
          body+='<tr><td class="m" style="font-size:11px">'+esc(w.week_from)+' → '+esc(w.week_to)+'</td>'+
                '<td class="n m">'+fmt(w.days)+'</td><td class="n m">'+money(w.amount)+'</td></tr>';
        });
        body+='</tbody></table>';
        if(held.length){
          body+='<p class="note" style="margin:0 0 8px;color:var(--warn)">Held back: '+
            held.map(function(w){ return esc(w.week_from)+' → '+esc(w.week_to)+' ('+money(w.amount)+')'; }).join(", ")+
            ' — that week is still in progress and can be sent once it closes.</p>';
        }
        body+='<p class="note" style="margin:0">Each week raises its own Additional Salary and lands here as <b>Unpaid</b> &mdash; '+
          'Paid once payroll submits the Salary Slip that carries it.</p>';
        confirmModal("Approve & send to payroll", body,
          "Send "+ready.length+" week"+(ready.length>1?"s":""),
          function(){
            call({ action:"pay_worker_submit", employee:emp, from_date:win.from||"", to_date:win.to||"", days:win.days||"" }, true)
              .then(function(d){
                if(d.error){ toast(d.error,"bad"); return; }
                var made=d.created||[];
                toast((made.length&&made[0].employee_name?made[0].employee_name:emp)+" · "+
                      made.length+" weekly payment"+(made.length>1?"s":"")+" · "+money(tot)+" sent to payroll","good");
                var m=el("pay-detail-modal"); if(m) m.classList.remove("on");
                if(win.refresh) win.refresh();
              })
              .catch(function(e){ toast("Could not submit: "+e.message,"bad"); });
          },
          "good");
      })
      .catch(function(e){ toast("Could not check pay weeks: "+e.message,"bad"); });
  }

  // ── print: opens a clean, self-contained window with both sheets ──
  function printAudit(){
    var r={from:el("au-from").value||"(start)", to:el("au-to").value||"(today)"};
    var farms=Object.keys(AU.farms).length?Object.keys(AU.farms).join(", "):("All "+TX("top_plural","Farms").toLowerCase());
    var t=AU.totals||{};
    function tbl(headers, bodyRows){
      var h='<table><thead><tr>';
      headers.forEach(function(x){ h+='<th>'+esc(x)+'</th>'; }); h+='</tr></thead><tbody>';
      bodyRows.forEach(function(cells){ h+='<tr>'; cells.forEach(function(c,i){ h+='<td'+(i>=cells._n?' class="n"':'')+'>'+c+'</td>'; }); h+='</tr>'; });
      return h+'</tbody></table>';
    }
    var sumRows=(AU.summary||[]).map(function(s){
      var a=[esc(s.farm),esc(taskName(s.task)),esc(s.block||""),esc(s.assignment||""),fmt(s.planned_people),fmt(s.assigned_count),fmt(s.actual_qty),fmt(s.workers),fmt(s.total_pay,2),fmt(s.paid_pay,2),fmt(s.unpaid_pay,2),esc(s.pay_status),esc(s.run_refs||""),esc(s.entered_by||"")];
      a._n=4; return a;
    });
    var detRows=(AU.detail||[]).map(function(d){
      var a=[esc(d.farm),esc(taskName(d.task)),esc(d.assignment||""),esc(d.emp_name||d.emp),esc(d.emp),esc(d.emp_type||""),esc(d.wdate||""),fmt(d.qty),fmt(d.amount,2),esc(d.pay_status),esc(d.run_ref||"")];
      a._n=7; return a;
    });
    var win=window.open("","_blank");
    if(!win){ alert("Please allow pop-ups to print the audit."); return; }
    var css='body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:24px;font-size:11px}'+
      'h1{font-size:18px;margin:0 0 2px}h2{font-size:13px;margin:22px 0 6px;border-bottom:2px solid #111;padding-bottom:3px}'+
      '.meta{color:#555;font-size:11px;margin-bottom:6px}'+
      'table{border-collapse:collapse;width:100%;margin-bottom:10px}'+
      'th,td{border:1px solid #ccc;padding:4px 6px;text-align:left}'+
      'th{background:#f0f0f0;font-size:9px;text-transform:uppercase;letter-spacing:.04em}'+
      'td.n,th.n{text-align:right}'+
      'tfoot td{font-weight:bold;background:#fafafa}'+
      '@media print{@page{size:landscape;margin:10mm}}';
    var head='<h1>'+esc(orgPrefix())+'Payroll Audit</h1><div class="meta">Confirmed actuals &middot; work done '+esc(r.from)+' to '+esc(r.to)+' &middot; '+esc(farms)+
      ' &middot; generated '+esc(todayISO())+'</div>'+
      '<div class="meta">Totals: '+fmt(t.tasks)+' tasks &middot; '+fmt(t.worker_days)+' worker-days &middot; KES '+fmt(t.total_pay)+' total ('+fmt(t.paid)+' paid, '+fmt(t.unpaid)+' unpaid)</div>';
    var body='<h2>Summary — by task</h2>'+
      tbl([TX("top_singular","Farm"),"Task",TX("unit_singular","Block"),"Assignment","Planned","Assigned","Qty","Workers","Total KES","Paid KES","Unpaid KES","Status","Run","Entered by"], sumRows)+
      '<h2>Detail — by worker &amp; day</h2>'+
      tbl([TX("top_singular","Farm"),"Task","Assignment","Worker","ID","Type","Date","Qty","Amount KES","Paid","Run"], detRows);
    win.document.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>'+esc(orgPrefix())+'Payroll Audit</title><style>'+css+'</style></head><body>'+head+body+
      '<script>window.onload=function(){setTimeout(function(){window.print();},250);};<\/script></body></html>');
    win.document.close();
  }

  // ── worker review sheet → Excel: one table per task with its day rows ──
  function exportWorkerExcel(btn){
    var d=WR.data;
    if(!d){ toast("Nothing loaded to export","bad"); return; }
    var old=btn.textContent; btn.textContent="Preparing…"; btn.style.pointerEvents="none";
    ensureXLSX(function(ok){
      btn.textContent=old; btn.style.pointerEvents="";
      if(!(ok && window.XLSX)){ exportWorkerCSV(d); return; }
      try{ buildWorkerXLSX(d); }
      catch(e){ exportWorkerCSV(d); }
    });
  }

  function workerPeople(t){
    var who=[];
    (t.assigned_by||[]).forEach(function(u){ who.push("Assigned by "+shortUser(u)); });
    (t.fm_approved_by||[]).forEach(function(u){ who.push("FM approved "+shortUser(u)); });
    (t.entered_by||[]).forEach(function(u){ who.push("Captured by "+shortUser(u)); });
    (t.hr_approved_by||[]).forEach(function(u){ who.push("HR approved "+shortUser(u)); });
    (t.gm_approved_by||[]).forEach(function(u){ who.push("GM approved "+shortUser(u)); });
    return who.join(" · ");
  }

  function workerFileBase(d){
    var info=(d&&d.info)||{};
    var nm=(info.employee_name||"worker").replace(/[^A-Za-z0-9]+/g,"_");
    return "Worker_review_"+(info.employee||"")+"_"+nm+"_"+(WR.from||"start")+"_to_"+(WR.to||"today");
  }

  function buildWorkerXLSX(d){
    var info=d.info||{}, k=d.kpi||{}, tasks=d.tasks||[], daily=d.daily||[];
    var byTask={};
    daily.forEach(function(r){
      var kk=(r.task||"")+"|"+(r.block||"")+"|"+(r.farm||"");
      (byTask[kk]=byTask[kk]||[]).push(r);
    });
    // ── sheet 1: worker + window summary ──
    var s1=[
      ["Worker payment review"],
      [],
      ["Worker", info.employee_name||"", "ID", info.employee||""],
      ["Designation", info.designation||"", "Type", info.employment_type||""],
      [TX("top_singular","Farm"), info.farm||"", "Joined", info.date_of_joining||""],
      ["Window", (WR.from||"start")+" → "+(WR.to||"today"), "Worked", (k.first_day||"")+" → "+(k.last_day||"")],
      [],
      ["Earned KES", k.earned||0, "Paid KES", k.paid_amt||0],
      ["Unpaid KES", k.payable_amt||0, "Days worked", k.days||0],
      ["Tasks", tasks.length, "Total qty", k.qty||0],
      [],
      ["Task",TX("unit_singular","Block"),"Standard",TX("top_singular","Farm"),"Worked from","Worked to","Days","Qty","Rate","Amount KES","Unpaid KES","Status"]
    ];
    tasks.forEach(function(t){
      s1.push([taskName(t.task), t.block||"", t.standard||"", t.farm||"", t.work_from||"", t.work_to||"", t.days||0, t.qty||0,
               Math.round((t.rate||0)*100)/100, t.amount||0, t.payable_amt||0, t.pay_status||""]);
    });
    s1.push(["TOTAL","","","","", k.days||0, k.qty||0, "", k.earned||0, k.payable_amt||0, ""]);
    // ── sheet 2: one table per task, day rows underneath — the Work & days view ──
    var s2=[];
    tasks.forEach(function(t){
      var kk=(t.task||"")+"|"+(t.block||"")+"|"+(t.farm||"");
      var rows=(byTask[kk]||[]).slice().sort(function(a,b){ return (a.wdate||"")<(b.wdate||"")?-1:1; });
      s2.push([(taskName(t.task)||"—")+" · "+(t.block||"—")+" · "+(t.farm||""), "", "", "KES "+fmt(t.amount,2), t.pay_status||""]);
      s2.push(["Task period", (t.plan_from||t.work_from||"")+" → "+(t.plan_to||t.work_to||""),
               "Worked", (t.work_from||"")+" → "+(t.work_to||"")+" ("+(t.days||0)+" days)"+(t.standard?(" · standard "+t.standard):"")]);
      if(t.assignments&&t.assignments.length) s2.push(["Assignments", t.assignments.join(", ")]);
      var who=workerPeople(t);
      if(who) s2.push(["Sign-offs", who]);
      s2.push(["Day worked","Presence","Qty done","Rate","Pay KES","Paid","Run"]);
      rows.forEach(function(r){
        var pres = r.scan_in ? ("P (in "+r.scan_in+")") : ((r.att_status||"")==="Absent" ? "A — marked Absent" : (r.att_status ? "P ("+r.att_status+")" : "? no record"));
        s2.push([r.wdate||"", pres, r.qty||0, Math.round((r.rate||0)*100)/100, r.amount||0,
                 r.in_payroll?(r.paid?"Paid":"Unpaid"):"Not in payroll", r.run_ref||""]);
      });
      s2.push([(t.days||0)+" days", t.qty||0, Math.round((t.rate||0)*100)/100+" avg", t.amount||0,
               (t.payable_amt>0.001? fmt(t.payable_amt,2)+" unpaid"
                 : t.pay_status==="Paid" ? "fully paid"
                 : t.sent_amt>0.001 ? "sent, awaiting payroll"
                 : "fully paid"), ""]);
      s2.push([]);
    });
    if(!s2.length) s2.push(["No confirmed work in this window"]);
    var wb=window.XLSX.utils.book_new();
    var ws1=window.XLSX.utils.aoa_to_sheet(s1);
    var ws2=window.XLSX.utils.aoa_to_sheet(s2);
    ws1["!cols"]=[{wch:22},{wch:26},{wch:14},{wch:16},{wch:12},{wch:8},{wch:10},{wch:10},{wch:12},{wch:12},{wch:12}];
    ws2["!cols"]=[{wch:34},{wch:30},{wch:14},{wch:26},{wch:16},{wch:16}];
    window.XLSX.utils.book_append_sheet(wb, ws1, "Summary");
    window.XLSX.utils.book_append_sheet(wb, ws2, "Tasks & days");
    window.XLSX.writeFile(wb, workerFileBase(d)+".xlsx");
  }

  function exportWorkerCSV(d){
    var daily=(d.daily||[]).map(function(r){ return {
      Date:r.wdate||"", Task:taskName(r.task), "Block":r.block||"", "Farm":r.farm||"",
      Qty:r.qty||0, Rate:Math.round((r.rate||0)*100)/100, "Pay KES":r.amount||0,
      Status:(r.in_payroll?(r.paid?"Paid":"Unpaid"):"Not in payroll"), Run:r.run_ref||""
    }; });
    if(!daily.length){ toast("No day rows to export","bad"); return; }
    var keys=Object.keys(daily[0]);
    function cell(v){ v=(v==null?"":String(v)); if(/[",\r\n]/.test(v)){ v='"'+v.replace(/"/g,'""')+'"'; } return v; }
    var lines=[keys.join(",")];
    daily.forEach(function(r){ lines.push(keys.map(function(kk){ return cell(r[kk]); }).join(",")); });
    dl(workerFileBase(d)+".csv", lines.join("\r\n"));
    toast("Excel library couldn't load — exported the day log as CSV instead","bad");
  }

  // ── Excel export: real two-sheet .xlsx via SheetJS (lazy CDN load), CSV fallback ──
  function exportAuditExcel(){
    var btn=el("au-xlsx"); var old=btn.textContent; btn.textContent="Preparing…"; btn.disabled=true;
    ensureXLSX(function(ok){
      if(ok && window.XLSX){
        try{ buildXLSX(); }
        catch(e){ exportAuditCSV(); }
      } else {
        exportAuditCSV();
      }
      btn.textContent=old; btn.disabled=false;
    });
  }

  function ensureXLSX(cb){
    if(window.XLSX){ cb(true); return; }
    var s=document.createElement("script");
    s.src="https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
    s.onload=function(){ cb(true); };
    s.onerror=function(){ cb(false); };
    document.head.appendChild(s);
  }

  // The organisation name comes from Work Management Settings via the page, so
  // an audit exported from another project is not headed with someone else's.
  function orgPrefix(){
    var org=(window.WM_ORG||"").trim();
    return org?org+" \u2014 ":"";
  }

  function auditFileBase(){
    var f=(el("au-from").value||"start"), t=(el("au-to").value||"today");
    var org=(window.WM_ORG||"").replace(/[^A-Za-z0-9]+/g,"_").replace(/^_|_$/g,"");
    return (org?org+"_":"")+"Payroll_Audit_"+f+"_to_"+t;
  }

  function buildXLSX(){
    var sum=(AU.summary||[]).map(function(s){ return {
      "Farm":s.farm, Task:taskName(s.task), "Block":s.block||"", Assignment:s.assignment||"",
      "Planner":s.planner_request||"", "From":s.from_date||"", "To":s.to_date||"",
      "Planned people":s.planned_people, "Assigned":s.assigned_count, "Variance":s.variance,
      "Actual qty":s.actual_qty, "Workers":s.workers, "Worker-days":s.worker_days,
      "Total KES":s.total_pay, "Paid KES":s.paid_pay, "Unpaid KES":s.unpaid_pay,
      "Status":s.pay_status, "Run(s)":s.run_refs||"", "Entered by":s.entered_by||"", "Entry date":s.entry_date||""
    }; });
    var det=(AU.detail||[]).map(function(d){ return {
      "Farm":d.farm, Task:taskName(d.task), "Block":d.block||"", Assignment:d.assignment||"",
      Worker:d.emp_name||d.emp, "ID":d.emp, "Type":d.emp_type||"", "Date":d.wdate||"",
      "Qty":d.qty, "Amount KES":d.amount, "In payroll":d.in_payroll, "Paid":d.pay_status, "Run":d.run_ref||""
    }; });
    var wb=window.XLSX.utils.book_new();
    var ws1=window.XLSX.utils.json_to_sheet(sum);
    var ws2=window.XLSX.utils.json_to_sheet(det);
    window.XLSX.utils.book_append_sheet(wb, ws1, "Summary");
    window.XLSX.utils.book_append_sheet(wb, ws2, "Detail");
    window.XLSX.writeFile(wb, auditFileBase()+".xlsx");
  }

  // CSV fallback (two files) if the Excel library can't load on this network
  function exportAuditCSV(){
    function toCSV(rows){
      if(!rows.length) return "";
      var keys=Object.keys(rows[0]);
      var lines=[keys.map(csvCell).join(",")];
      rows.forEach(function(r){ lines.push(keys.map(function(k){ return csvCell(r[k]); }).join(",")); });
      return lines.join("\r\n");
    }
    function csvCell(v){ v=(v==null?"":String(v)); if(/[",\r\n]/.test(v)){ v='"'+v.replace(/"/g,'""')+'"'; } return v; }
    var sum=(AU.summary||[]).map(function(s){ return {
      "Farm":s.farm,Task:taskName(s.task),"Block":s.block||"",Assignment:s.assignment||"",Planner:s.planner_request||"",
      From:s.from_date||"",To:s.to_date||"","Planned people":s.planned_people,Assigned:s.assigned_count,Variance:s.variance,
      "Actual qty":s.actual_qty,Workers:s.workers,"Worker-days":s.worker_days,"Total KES":s.total_pay,
      "Paid KES":s.paid_pay,"Unpaid KES":s.unpaid_pay,Status:s.pay_status,"Run(s)":s.run_refs||"","Entered by":s.entered_by||"","Entry date":s.entry_date||""
    }; });
    var det=(AU.detail||[]).map(function(d){ return {
      "Farm":d.farm,Task:taskName(d.task),"Block":d.block||"",Assignment:d.assignment||"",Worker:d.emp_name||d.emp,ID:d.emp,
      Type:d.emp_type||"",Date:d.wdate||"",Qty:d.qty,"Amount KES":d.amount,"In payroll":d.in_payroll,Paid:d.pay_status,Run:d.run_ref||""
    }; });
    dl(auditFileBase()+"_summary.csv", toCSV(sum));
    dl(auditFileBase()+"_detail.csv", toCSV(det));
    alert("Excel library couldn't load on this network, so the audit was exported as two CSV files (summary + detail). They open directly in Excel.");
  }

  function dl(name, text){
    var blob=new Blob(["﻿"+text], {type:"text/csv;charset=utf-8;"});
    var url=URL.createObjectURL(blob);
    var a=document.createElement("a"); a.href=url; a.download=name; document.body.appendChild(a); a.click();
    setTimeout(function(){ document.body.removeChild(a); URL.revokeObjectURL(url); }, 400);
  }

  function stateTag(s){
    s=s||"Draft";
    var cls="unpaid";
    if(s==="Paid") cls="paid";
    else if(s==="Unpaid") cls="pending";
    else if(s==="Rejected") cls="submitted";
    var label = s==="Unpaid" ? "Unpaid" : s;
    return '<span class="tag '+cls+'">'+esc(label)+'</span>';
  }

  // ════════════════════════════════════════════════
  //  RUN DETAIL (shared, read-only lines) — via wm_dashboard.payment_detail
  //  wm_payment has no line-detail action; the dashboard endpoint does.
  // ════════════════════════════════════════════════
  function openRunDetail(name){
    var m=el("pay-run-modal");
    el("pr-title").firstChild.textContent="Payment run";
    el("pr-sub").textContent=name;
    el("pr-body").innerHTML='<div class="loading">Loading lines…</div>';
    el("pr-foot").innerHTML='<button type="button" class="btn" id="pr-dismiss">Close</button>';
    el("pr-dismiss").onclick=function(){ m.classList.remove("on"); };
    m.classList.add("on");
    fetch("/api/method/wm_dashboard?action=payment_detail&payment="+encodeURIComponent(name),
      { headers:{ "Accept":"application/json" }, credentials:"same-origin" })
      .then(function(r){ return r.json(); })
      .then(function(j){
        var d=j.message||{};
        var p=d.payment||{}; var lines=d.lines||[];
        el("pr-title").firstChild.textContent=p.run_title||name;
        el("pr-sub").textContent=name+" · "+stateText(p.workflow_state);
        var h='';
        h+='<div class="rc-figs" style="padding:0 0 14px;border-bottom:1px solid var(--faint);margin-bottom:14px">'+
           '<div class="rc-fig"><div class="rf-k">Workers</div><div class="rf-v">'+fmt(p.total_workers)+'</div></div>'+
           '<div class="rc-fig"><div class="rf-k">Amount</div><div class="rf-v">'+money(p.amount)+'</div></div>'+
           '<div class="rc-fig"><div class="rf-k">Period</div><div class="rf-v" style="font-size:13px">'+esc(p.period_from||"?")+' → '+esc(p.period_to||"?")+'</div></div>'+
           '</div>';
        if(!lines.length){
          h+='<div class="empty">No payment lines recorded on this run.</div>';
        } else {
          h+='<div class="tablewrap"><div class="tablescroll"><table><thead><tr>'+
             '<th>Worker</th><th>'+esc(TX("top_singular","Farm"))+'</th><th class="n">Days</th><th class="n">Qty</th><th class="n">Amount</th></tr></thead><tbody>';
          lines.forEach(function(ln){
            h+='<tr><td>'+esc(ln.employee_name||ln.employee||"")+'</td><td>'+esc(lbl(ln.farm)||"")+'</td>'+
               '<td class="n m">'+fmt(ln.days)+'</td><td class="n m">'+fmt(ln.qty)+'</td><td class="n m">'+money(ln.amount)+'</td></tr>';
          });
          h+='</tbody><tfoot><tr><td colspan="4">Amount</td><td class="n m">'+money(p.amount)+'</td></tr></tfoot></table></div></div>';
        }
        el("pr-body").innerHTML=h;
      })
      .catch(function(){ el("pr-body").innerHTML='<div class="err">Could not load run lines.</div>'; });
  }
  function stateText(s){ return s==="Unpaid"?"Unpaid":(s||"Draft"); }

  // ════════════════════════════════════════════════
  //  CONFIRM MODAL (generic)
  // ════════════════════════════════════════════════
  function confirmModal(title, bodyHtml, goLabel, onConfirm, goKind){
    var m=el("pay-confirm-modal");
    el("pc-title").textContent=title;
    el("pc-body").innerHTML=bodyHtml;
    var go=el("pc-go");
    go.textContent=goLabel||"Confirm";
    go.className="btn "+(goKind==="good"?"good":"pay");
    go.onclick=function(){ m.classList.remove("on"); onConfirm&&onConfirm(); };
    el("pc-cancel").onclick=function(){ m.classList.remove("on"); };
    el("pc-x").onclick=function(){ m.classList.remove("on"); };
    m.classList.add("on");
  }

  // ── accounts badge on the tab ──
  function updateAccBadge(){
    var b=el("tab-acc-cnt");
    if(!b) return;
    if(ST.accCount>0){ b.textContent=ST.accCount; b.style.display="inline-block"; }
    else { b.style.display="none"; }
  }
  function refreshAccountsCount(){
    // limit=1: we only want the total, not the page
    call({ action:"pay_pending", limit:1 }).then(function(d){
      ST.accCount=d.total||0; updateAccBadge();
    }).catch(function(){});
  }

  // ════════════════════════════════════════════════
  //  INIT
  // ════════════════════════════════════════════════
  function wireModalsBackdrop(){
    ["pay-detail-modal","pay-run-modal","pay-confirm-modal"].forEach(function(id){
      var m=el(id);
      m.addEventListener("click", function(e){ if(e.target===m) m.classList.remove("on"); });
    });
    el("pd-close").onclick=function(){ el("pay-detail-modal").classList.remove("on"); };
    el("pd-dismiss").onclick=function(){ el("pay-detail-modal").classList.remove("on"); };
    el("pr-close").onclick=function(){ el("pay-run-modal").classList.remove("on"); };
    document.addEventListener("keydown", function(e){
      if(e.key==="Escape"){
        ["pay-detail-modal","pay-run-modal","pay-confirm-modal"].forEach(function(id){ el(id).classList.remove("on"); });
      }
    });
  }

  // WAIT FOR THE MAP BEFORE THE FIRST RENDER.
  // Every list on this screen prints its task through taskName(), and nothing
  // re-renders when a later answer arrives. The map used to be fetched by a call
  // nobody joined, so whether a row read "Coffee picking" or "TASK-2026-00155"
  // came down to which of two independent requests landed first -- undefined,
  // and free to differ between a local bench and a deployed site, or between two
  // loads of the same page. Joined now, not raced.
  //
  // It still cannot stop the screen opening, which is what the old comment here
  // was protecting: the call is caught, so a failure resolves instead of
  // rejecting, and an answer slower than the cap is abandoned. taskName() falls
  // back to the docname in both cases.
  var TASK_NAMES_WAIT = 4000;
  function taskNamesReady(){
    var got = call({action:"task_names"}, false, "wm_dashboard").then(function(d){
      TASK_NAMES = (d && d.task_names) || {};
    }).catch(function(){});
    return Promise.race([got, new Promise(function(done){
      setTimeout(done, TASK_NAMES_WAIT);
    })]);
  }

  // ===================================================================
  // PAYROLL CHECKS. HR picks the dates to pay and starts a check. Each farm
  // manager fixes their farm's duplicate days and unfinished records and
  // approves it; HR clears what crosses farms; the GM approves; only then do
  // those worker-days go to payroll. One worker, one day, one task.
  // ===================================================================
  var PC={ open:"", farm:"", me:{}, d:null, list:null };
  var PC_STEPS=["Farm Review","HR Review","GM Review","Approved","Sent"];
  function pcStyle(){
    if(el("pc-style")) return;
    var s=document.createElement("style"); s.id="pc-style";
    s.textContent=
      "#wpay .pc-new{display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin:6px 0 14px;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:#fff}"+
      "#wpay .pc-new label{display:block;font-size:9.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--mute);margin-bottom:3px}"+
      "#wpay .pc-list{display:grid;gap:8px;margin-bottom:16px}"+
      "#wpay .pc-item{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:10px 14px;border:1px solid var(--line);border-radius:12px;background:#fff;cursor:pointer}"+
      "#wpay .pc-item:hover{border-color:var(--ink)}#wpay .pc-item.on{border-color:var(--ink);box-shadow:var(--shm)}"+
      "#wpay .pc-item b{font-size:13px}#wpay .pc-item .pc-sub{color:var(--mute);font-size:11.5px}"+
      "#wpay .pc-chip{display:inline-block;font-size:9.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;padding:2px 9px;border-radius:999px;border:1px solid var(--line);background:var(--wash);color:var(--mute)}"+
      "#wpay .pc-chip.ok{background:#f0fdf4;border-color:#bbf7d0;color:#15803d}#wpay .pc-chip.wait{background:#fffbeb;border-color:#fde68a;color:#a16207}"+
      "#wpay .pc-chip.bad{background:#fef2f2;border-color:#fecaca;color:#b91c1c}"+
      "#wpay .pc-steps{display:flex;gap:4px;flex-wrap:wrap;margin:8px 0 12px}"+
      "#wpay .pc-step{font-size:10px;font-weight:600;padding:4px 10px;border-radius:999px;background:var(--wash);color:var(--mute);border:1px solid var(--line)}"+
      "#wpay .pc-step.done{background:#f0fdf4;color:#15803d;border-color:#bbf7d0}#wpay .pc-step.now{background:var(--ink);color:#fff;border-color:var(--ink)}"+
      "#wpay .pc-farms{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:8px;margin:8px 0 14px}"+
      "#wpay .pc-farm{padding:11px 13px;border:1px solid var(--line);border-radius:12px;background:#fff}"+
      "#wpay .pc-farm h4{margin:0 0 6px;font-size:13px;display:flex;justify-content:space-between;gap:6px;align-items:center}"+
      "#wpay .pc-farm .pc-n{font-size:11.5px;color:var(--mute);line-height:1.6}#wpay .pc-farm .pc-n b{color:var(--ink)}"+
      "#wpay .pc-farm .pc-n b.bad{color:#b91c1c}"+
      "#wpay .pc-bar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:10px 0}"+
      "#wpay .pc-reason{flex:1;min-width:220px;font-family:inherit;font-size:12.5px;padding:8px 11px;border:1px solid var(--line);border-radius:8px}"+
      "#wpay .pc-sec{margin:18px 0 6px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--mute)}"+
      "#wpay .pc-copy{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:3px 0}"+
      "#wpay .pc-copy.keep{font-weight:600}#wpay .pc-copy.zero{color:var(--mute)}"+
      "#wpay .pc-note{padding:9px 13px;border:1px dashed var(--line);border-radius:10px;font-size:12px;color:var(--mute);margin:6px 0}"+
      "#wpay .pc-back{padding:10px 13px;border:1px solid #fecaca;background:#fef2f2;border-radius:10px;font-size:12.5px;margin:6px 0}"+
      "@media(max-width:640px){#wpay .pc-farms{grid-template-columns:1fr}}";
    document.head.appendChild(s);
  }
  function pcChip(st){
    var k=(st==="Approved"||st==="Sent")?"ok":(st==="Cancelled"?"bad":"wait");
    return '<span class="pc-chip '+k+'">'+esc(st)+'</span>';
  }
  function pcDates(c){ return esc(c.period_from)+' → '+esc(c.period_to)+(c.is_top_up?' · top-up':''); }
  function pcMine(c, me){
    // does this check wait on me right now?
    if(c.status==="Farm Review") return (c.farms||[]).some(function(f){ return f.status!=="Approved" && (me.gm || (me.approve_farms||me.fm_farms||[]).indexOf(f.farm)>=0); });
    if(c.status==="HR Review") return !!me.hr;
    if(c.status==="GM Review") return !!(me.gm||me.gm_si);
    if(c.status==="Approved") return !!me.can_send;
    return false;
  }
  function pcBadge(){
    call({action:"chk_list"}).then(function(d){
      if(d.error) return;
      var me=d.me||{}, n=(d.checks||[]).filter(function(c){ return pcMine(c, me); }).length;
      var b=el("tab-pc-cnt"); if(b){ b.textContent=n; b.style.display=n?"":"none"; }
    }).catch(function(){});
  }
  function loadChecks(){
    pcStyle();
    var box=el("pc-body"); box.className="loading"; box.innerHTML="Loading…";
    call({action:"chk_list"}).then(function(d){
      box.className="";
      if(d.error){ box.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      PC.me=d.me||{}; PC.list=d;
      var me=PC.me, h='';
      if(!me.gate) h+='<div class="pc-note">Payment does not wait for payroll checks yet (Settings → Payroll check). Run checks now; once the first one has been through, switch the gate on so nothing is paid without one.</div>';
      if(me.hr){
        var y=new Date(); y.setDate(y.getDate()-1);
        h+='<div class="pc-new"><div><label for="pc-from">Pay from</label><input type="date" id="pc-from"></div>'+
           '<div><label for="pc-to">Pay to</label><input type="date" id="pc-to" max="'+iso(y)+'"></div>'+
           '<label style="display:flex;gap:6px;align-items:center;text-transform:none;letter-spacing:0;font-size:12px;color:var(--ink);margin:0 0 8px"><input type="checkbox" id="pc-top"> Top-up (late work inside dates already sent)</label>'+
           '<button class="btn solid" id="pc-create">Start payroll check</button></div>';
      }
      var late=d.late||[];
      if(late.length){
        var lt=0; late.forEach(function(x){ lt+=x.amount||0; });
        h+='<div class="pc-note"><b>Late work waiting for a top-up check: '+money(lt)+'</b> — '+late.map(function(x){
          return esc(x.farm)+' '+fmt(x.worker_days)+' worker-days ('+esc(x.date_from)+' → '+esc(x.date_to)+')'; }).join(" · ")+'</div>';
      }
      var cs=d.checks||[];
      if(!cs.length) h+='<div class="empty">No payroll checks yet.'+(me.hr?' Pick the dates to pay above.':' HR starts one before each payroll.')+'</div>';
      else{
        h+='<div class="pc-list">';
        cs.forEach(function(c){
          var fa=(c.farms||[]).map(function(f){ return esc(f.farm)+(f.status==="Approved"?' ✓':''); }).join(' · ');
          h+='<div class="pc-item'+(PC.open===c.name?' on':'')+'" data-pc="'+esc(c.name)+'"><b>'+esc(c.name)+'</b><span>'+pcDates(c)+'</span>'+pcChip(c.status)+
             (pcMine(c, me)?'<span class="pc-chip bad">your turn</span>':'')+
             '<span class="pc-sub">'+fa+(c.worker_days?' · '+fmt(c.worker_days)+' worker-days · '+money(c.amount):'')+
             (c.dups_fixed?' · '+fmt(c.dups_fixed)+' duplicate days fixed ('+money(c.amount_zeroed)+')':'')+'</span></div>';
        });
        h+='</div>';
      }
      h+='<div id="pc-open"></div>';
      box.innerHTML=h;
      if(el("pc-create")) el("pc-create").onclick=pcCreate;
      box.querySelectorAll("[data-pc]").forEach(function(x){ x.onclick=function(){ PC.open=x.getAttribute("data-pc"); PC.farm="";
        box.querySelectorAll("[data-pc]").forEach(function(o){ o.classList.toggle("on", o===x); }); openCheck(); }; });
      var first=PC.open || (cs.filter(function(c){ return pcMine(c, me); })[0]||cs.filter(function(c){ return c.status!=="Cancelled"&&c.status!=="Sent"; })[0]||{}).name;
      if(first){ PC.open=first; var it=box.querySelector('[data-pc="'+first+'"]'); if(it) it.classList.add("on"); openCheck(); }
      var n=cs.filter(function(c){ return pcMine(c, me); }).length, b=el("tab-pc-cnt"); if(b){ b.textContent=n; b.style.display=n?"":"none"; }
    }).catch(function(e){ box.className=""; box.innerHTML='<div class="empty">Could not load: '+esc(e.message)+'</div>'; });
  }
  function pcCreate(){
    var f=el("pc-from").value, t=el("pc-to").value, top=el("pc-top").checked?1:0;
    if(!f||!t){ toast("Pick the dates to pay","bad"); return; }
    var b=el("pc-create"); b.disabled=true;
    call({action:"chk_create", from_date:f, to_date:t, top_up:top}, true).then(function(r){
      b.disabled=false;
      if(r.error){ toast(r.error,"bad"); return; }
      toast("Payroll check "+r.name+" started; farm managers have been told");
      PC.open=r.name; loadChecks();
    }).catch(function(e){ b.disabled=false; toast(e.message,"bad"); });
  }
  function pcReason(){ var r=el("pc-reason"); var v=(r&&r.value||"").trim(); if(!v){ toast("Write the reason in the box first","bad"); if(r) r.focus(); } return v; }
  function pcDo(args, okMsg, btn){
    args.check=(PC.d && PC.d.check && PC.d.check.name) || PC.open;   // the one on screen
    return call(args, true).then(function(r){
      if(r.error){ if(btn) btn.disabled=false; toast(r.error,"bad"); return; }
      toast(okMsg); loadChecks();
    }).catch(function(e){ if(btn) btn.disabled=false; toast(e.message,"bad"); });
  }
  function openCheck(){
    var box=el("pc-open"); if(!box) return;
    // the last check opened is the one shown: a slow answer for an earlier one must not
    // put its figures above another check's approve button
    var asked=(PC.seq=(PC.seq||0)+1);
    box.innerHTML='<div class="loading">Loading '+esc(PC.open)+'…</div>';
    call({action:"chk_detail", check:PC.open, farm:PC.farm||""}).then(function(d){
      if(asked!==PC.seq) return;
      if(d.error){ box.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      PC.d=d; renderCheck(d);
    }).catch(function(e){ if(asked!==PC.seq) return; box.innerHTML='<div class="empty">Could not load: '+esc(e.message)+'</div>'; });
  }
  // ── ISSUES: everything in these dates that must be fixed or acknowledged ──
  var PCI={ code:"", sel:{} };
  function pcIssues(c, me){
    var box=el("pc-iss"); if(!box) return;
    box.innerHTML='<div class="loading">Checking every worker-day in these dates…</div>';
    call({action:"chk_issues", check:c.name, farm:PC.farm||""}).then(function(d){
      if(d.error){ box.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      var counts=d.counts||[], iss=d.issues||[], h='';
      var open=counts.reduce(function(a,x){ return a+x.open; },0);
      h+='<div class="pc-sec">Issues to clear ('+fmt(open)+' open)</div>';
      if(!counts.length){ box.innerHTML=h+'<div class="pc-note">Nothing to clear: no quantity, rate, attendance or approval problems in these dates.</div>'; return; }
      h+='<div class="pc-bar" style="flex-wrap:wrap">';
      counts.forEach(function(x){
        var k=x.owner+"|"+x.code, on=(PCI.code===k);
        h+='<button class="btn sm'+(on?' solid':'')+'" data-pck="'+esc(k)+'" title="'+esc(x.title)+'">'+
           esc(x.owner)+' · '+esc(x.title)+' <b>'+fmt(x.open)+'</b>'+(x.cleared?' <span style="opacity:.6">('+fmt(x.cleared)+' cleared)</span>':'')+
           (x.cls==="block"?' <span class="pc-chip bad">must fix</span>':' <span class="pc-chip wait">acknowledge</span>')+'</button>';
      });
      h+='</div>';
      if(!PCI.code){ PCI.code=(counts.filter(function(x){ return x.open; })[0]||counts[0]).owner+"|"+(counts.filter(function(x){ return x.open; })[0]||counts[0]).code; }
      var parts=PCI.code.split("|"), shown=iss.filter(function(i){ return i.owner===parts[0] && i.code===parts[1]; });
      var cls=(shown[0]||{}).cls, mine=shown.length && (me.gm || (parts[0]==="GM"&&me.gm_si) || (parts[0]==="HR"&&me.hr) || (parts[0]!=="GM"&&parts[0]!=="HR"&&(me.hr||(me.fm_farms||[]).indexOf(parts[0])>=0)));
      var fixOps={rate_mismatch:[["recompute","Recompute"]], left_but_earning:[["zero","Zero"]], off_crew:[["zero","Zero"]],
        qty_outlier_hard:[["set_qty","Correct qty"],["zero","Zero"]], qty_outlier:[["set_qty","Correct qty"],["zero","Zero"]],
        absent_paid:[["zero","Zero"]], ghost_days:[["zero","Zero"]], presence_confirmed:[["zero","Zero"]], confirmed_absent:[["zero","Zero"]], leave_paid:[["zero","Zero"]], off_paid:[["zero","Zero"]]};
      if(parts[1]==="missing_work"){
        // fixed in Actuals > Missing work: enter the work or give a reason there
        var mwq="tab=missing&from="+encodeURIComponent(c.period_from)+"&to="+encodeURIComponent(c.period_to);
        h+='<div class="pc-bar"><a class="btn sm solid" href="/work-actuals?'+mwq+'&farm='+encodeURIComponent(parts[0])+'" target="_blank" rel="noopener">Open Missing work for '+esc(parts[0])+'</a>'+
           '<span style="font-size:11px;color:var(--mute)">Present (scan or attendance) with no work recorded and no reason given. Enter the work, or say why there was none.</span></div>';
      }
      if(mine && cls==="ack") h+='<div class="pc-bar"><button class="btn sm good" id="pci-ack">Acknowledge selected</button><label style="font-size:12px"><input type="checkbox" id="pci-all"> select all '+fmt(shown.filter(function(i){return !i.acked;}).length)+'</label><span style="font-size:11px;color:var(--mute)">'+((me.hr||me.gm||me.gm_si)?'Reason optional for HR and the GM; logged per row.':'Uses the reason box above; logged per row.')+'</span></div>';
      h+='<div class="tablewrap"><div class="tablescroll"><table><thead><tr>'+(cls==="ack"&&mine?'<th></th>':'')+'<th>Worker</th><th>Date</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Record</th><th>Detail</th><th class="n">KES</th><th>State</th><th></th></tr></thead><tbody>';
      shown.forEach(function(i){
        var ops=(fixOps[i.code]||[]).map(function(o){ return o[0]==="set_qty"?
            '<input type="number" min="0" step="any" style="width:70px" data-pciq="'+esc(i.row)+'" placeholder="qty"> <button class="btn sm" data-pcio="set_qty" data-pcir="'+esc(i.row)+'">Correct</button>' :
            '<button class="btn sm" data-pcio="'+o[0]+'" data-pcir="'+esc(i.row)+'">'+o[1]+'</button>'; }).join(" ");
        h+='<tr>'+(cls==="ack"&&mine?'<td>'+(i.acked?'':'<input type="checkbox" data-pcis="'+esc(i.key)+'">')+'</td>':'')+
           '<td>'+esc(i.employee_name||i.employee||"")+'</td><td>'+esc(i.work_date)+'</td><td>'+esc(i.farm||"")+'</td>'+
           '<td>'+(i.code==="missing_work"?(i.doc?'<a href="/work-actuals?assignment='+encodeURIComponent(i.doc)+'&date='+encodeURIComponent(i.work_date)+'&emp='+encodeURIComponent(i.employee)+'" target="_blank" rel="noopener">Enter work</a>':'<a href="/work-actuals?tab=missing&farm='+encodeURIComponent(i.farm||"")+'&from='+encodeURIComponent(i.work_date)+'&to='+encodeURIComponent(i.work_date)+'" target="_blank" rel="noopener">Missing work</a>'):'<a href="/app/work-management-actuals/'+esc(i.doc)+'" target="_blank" rel="noopener">'+esc(i.doc)+'</a>')+'</td><td>'+esc(i.detail)+'</td>'+
           '<td class="n m">'+money(i.amount)+'</td><td>'+(i.acked?'<span class="pc-chip ok" title="'+esc(i.ack_reason||"")+'">acknowledged by '+esc(i.acked_by||"")+'</span>':(i.cls==="block"?'<span class="pc-chip bad">open</span>':'<span class="pc-chip wait">open</span>'))+'</td>'+
           '<td>'+(mine&&!i.acked&&i.key===i.row?ops:'')+'</td></tr>';
      });
      h+='</tbody></table></div></div>';
      if((d.issues_total||0)>iss.length) h+='<div class="pc-note">Showing the first '+fmt(iss.length)+' of '+fmt(d.issues_total)+'.</div>';
      box.innerHTML=h;
      box.querySelectorAll("[data-pck]").forEach(function(b){ b.onclick=function(){ PCI.code=b.getAttribute("data-pck"); pcIssues(c, me); }; });
      if(el("pci-all")) el("pci-all").onchange=function(){ var on=this.checked; box.querySelectorAll("[data-pcis]").forEach(function(x){ x.checked=on; }); };
      if(el("pci-ack")) el("pci-ack").onclick=function(){
        // HR and the GM need no reason to acknowledge (a default is logged); a farm manager does
        var r=(el("pc-reason")&&el("pc-reason").value||"").trim();
        if(!r && !(me.hr||me.gm||me.gm_si)){ r=pcReason(); if(!r) return; }
        var keys=[]; box.querySelectorAll("[data-pcis]").forEach(function(x){ if(x.checked) keys.push(x.getAttribute("data-pcis")); });
        if(!keys.length){ toast("Tick the rows to acknowledge","bad"); return; }
        this.disabled=true;
        call({action:"chk_ack", check:c.name, code:parts[1], keys:keys.join(","), reason:r}, true).then(function(x){
          if(x.error){ toast(x.error,"bad"); pcIssues(c, me); return; }
          toast(fmt(x.acknowledged)+" acknowledged and logged"); openCheck(); })
          .catch(function(e){ toast(e.message,"bad"); pcIssues(c, me); });
      };
      box.querySelectorAll("[data-pcio]").forEach(function(b){ b.onclick=function(){
        var r=pcReason(); if(!r) return;
        var op=b.getAttribute("data-pcio"), row=b.getAttribute("data-pcir"), args={action:"chk_fix_row", check:c.name, code:parts[1], row:row, op:op, reason:r};
        if(op==="set_qty"){ var q=box.querySelector('[data-pciq="'+row+'"]'); if(!q||q.value===""){ toast("Type the correct quantity","bad"); return; } args.qty=q.value; }
        b.disabled=true;
        call(args, true).then(function(x){ if(x.error){ toast(x.error,"bad"); b.disabled=false; return; } toast("Fixed and logged: KES "+fmt(x.amount,2)); openCheck(); });
      }; });
    }).catch(function(e){ box.innerHTML='<div class="empty">Could not load issues: '+esc(e.message)+'</div>'; });
  }

  // ── PAY SHEET: one row per worker, click for their days (work_management/pay_sheet.py) ──
  // HR checks every worker's pay here before payroll. A national holiday worked with a
  // check-in scan is paid double; without a scan HR decides (Approve / Refuse double).
  var PCS={ tab:"iss", d:null, check:"", farm:"", q:"", sort:"total", dir:-1, open:{} };
  function pcsCall(method, args, write){
    var p=new URLSearchParams(); for(var k in args){ if(args[k]!=null) p.append(k, args[k]); }
    var opt={ headers:{ "Accept":"application/json" }, credentials:"same-origin", method:write?"POST":"GET" };
    var url="/api/method/"+method;
    if(write){ opt.headers["Content-Type"]="application/x-www-form-urlencoded";
      opt.headers["X-Frappe-CSRF-Token"]=(window.frappe&&window.frappe.csrf_token)||""; opt.body=p.toString(); }
    else url+="?"+p.toString();
    return fetch(url, opt).then(function(r){ return r.json().then(function(j){
      if(r.ok) return j.message||{};
      var msg="HTTP "+r.status;
      try{ var sm=JSON.parse(j._server_messages||"[]"); if(sm.length) msg=JSON.parse(sm[0]).message||msg; }catch(e){}
      if(msg.indexOf("HTTP")===0 && j.exception) msg=String(j.exception).replace(/^[\w.]+: /,"");
      throw new Error(msg);
    }, function(){ throw new Error("HTTP "+r.status); }); });
  }
  function pcSheet(c){
    var box=el("pc-sheet"); if(!box) return;
    if(PCS.check!==c.name){ PCS.check=c.name; PCS.farm=""; PCS.q=""; PCS.open={}; PCS.d=null; }
    box.innerHTML='<div class="loading">Adding up every worker\'s pay in '+esc(c.name)+'…</div>';
    pcsCall("work_management.pay_sheet.get", {check:c.name, farm:PCS.farm||""}).then(function(d){ PCS.d=d; pcsDraw(); })
      .catch(function(e){ box.innerHTML='<div class="empty">Could not load the pay sheet: '+esc(e.message)+'</div>'; });
  }
  function pcsWorkerTotals(w){
    w.base=0; w.holiday_extra=0; w.total=0; w.no_scan_days=0;
    w.days_of.forEach(function(x){ w.base+=x.base||0; w.holiday_extra+=x.holiday_extra||0; w.total+=x.amount||0;
      if(x.holiday_status==="No scan — not doubled") w.no_scan_days++; });
    w.flags=(w.flags||[]).filter(function(f){ return f!=="Holiday, no scan"; });
    if(w.no_scan_days) w.flags.unshift("Holiday, no scan");
  }
  function pcsDraw(){
    var box=el("pc-sheet"), d=PCS.d; if(!box||!d) return;
    var q=(PCS.q||"").toLowerCase(), ws=(d.workers||[]).filter(function(w){
      return !q || (w.employee_name||"").toLowerCase().indexOf(q)>=0 || (w.employee||"").toLowerCase().indexOf(q)>=0; });
    var k=PCS.sort, dir=PCS.dir;
    ws.sort(function(a,b){ var x=a[k], y=b[k]; if(typeof x==="string"||typeof y==="string") return dir*String(x||"").localeCompare(String(y||"")); return dir*((x||0)-(y||0)); });
    var t={days:0, base:0, holiday_extra:0, total:0}; ws.forEach(function(w){ t.days+=w.days; t.base+=w.base; t.holiday_extra+=w.holiday_extra; t.total+=w.total; });
    var farms=[]; (d.workers||[]).forEach(function(w){ (w.farms||[]).forEach(function(f){ if(f&&farms.indexOf(f)<0) farms.push(f); }); }); farms.sort();
    var h='<div class="pc-sec">Pay sheet · '+fmt(ws.length)+' workers · '+money(t.total)+'</div>';
    h+='<div class="pc-bar"><select id="pcs-farm"><option value="">All '+esc(TX("top_plural","farms"))+'</option>'+
       farms.concat(PCS.farm&&farms.indexOf(PCS.farm)<0?[PCS.farm]:[]).map(function(f){ return '<option'+(f===PCS.farm?' selected':'')+'>'+esc(f)+'</option>'; }).join('')+'</select>'+
       '<input id="pcs-q" class="pc-reason" style="flex:0 1 240px" placeholder="Search worker or ID" value="'+esc(PCS.q)+'">'+
       '<a class="btn sm" href="/api/method/work_management.pay_sheet.xlsx?check='+encodeURIComponent(PCS.check)+'&farm='+encodeURIComponent(PCS.farm||"")+'">Download Excel</a>'+
       (d.can_decide&&d.totals.no_scan_days?'<span style="font-size:11px;color:var(--mute)">'+fmt(d.totals.no_scan_days)+' holiday day(s) worked with no scan: open the worker, write the reason above, then Approve double or Refuse double.</span>':'')+'</div>';
    (d.farm_changes||[]).forEach(function(fc){ if(Math.abs(fc.extra_after||0)>=0.01)
      h+='<div class="pc-note"><b>'+esc(fc.farm)+': changed after FM approval: '+(fc.extra_after>0?'+':'')+money(fc.extra_after)+'</b> of holiday pay changed after '+esc(fc.farm)+' was approved ('+esc(String(fc.approved_at||"").slice(0,16))+'). The farm manager does not approve again; HR sees it here.</div>'; });
    var cols=[["employee_name","Worker"],["employee","ID"],["employment_type","Type"],["farm",TX("top_singular","Farm")],["days","Days",1],["activities","Activities",1],
      ["base","Base pay",1],["holiday_extra","Holiday extra",1],["total","Total",1],["flags","Flags"]];
    var stick='position:sticky;left:0;background:#fff;z-index:1';
    h+='<div class="tablewrap"><div class="tablescroll" style="max-height:620px;overflow:auto"><table><thead><tr>'+
       cols.map(function(cc,i){ return '<th data-pcss="'+cc[0]+'"'+(cc[2]?' class="n"':'')+' style="cursor:pointer'+(i===0?';left:0;z-index:3':'')+'">'+esc(cc[1])+(PCS.sort===cc[0]?(PCS.dir>0?' ▲':' ▼'):'')+'</th>'; }).join('')+'</tr></thead><tbody>';
    h+='<tr style="font-weight:700"><td style="'+stick+'">Total</td><td></td><td></td><td></td><td class="n">'+fmt(t.days)+'</td><td></td><td class="n m">'+money(t.base)+'</td><td class="n m">'+money(t.holiday_extra)+'</td><td class="n m">'+money(t.total)+'</td><td></td></tr>';
    ws.forEach(function(w){
      var amber=w.no_scan_days?'background:#fef3c7':'';
      h+='<tr data-pcsw="'+esc(w.employee)+'" style="cursor:pointer;'+amber+'"><td style="'+stick+(amber?';background:#fef3c7':'')+'">'+(PCS.open[w.employee]?'▾ ':'▸ ')+esc(w.employee_name)+'</td><td>'+esc(w.employee)+'</td><td>'+esc(w.employment_type||"")+'</td><td>'+esc((w.farms||[]).join(", "))+'</td>'+
         '<td class="n">'+fmt(w.days)+'</td><td class="n">'+fmt(w.activities)+'</td><td class="n m">'+money(w.base)+'</td><td class="n m">'+(w.holiday_extra?money(w.holiday_extra):'—')+'</td><td class="n m"><b>'+money(w.total)+'</b></td>'+
         '<td>'+(w.flags||[]).map(function(f){ return '<span class="pc-chip'+(f==="Holiday, no scan"?' wait':(f==="Changed after FM approval"?' bad':''))+'">'+esc(f)+'</span>'; }).join(' ')+'</td></tr>';
      if(PCS.open[w.employee]) h+='<tr><td colspan="10" style="background:var(--wash);padding:8px 10px">'+pcsDays(w, d.can_decide)+'</td></tr>';
    });
    h+='</tbody></table></div></div>';
    box.innerHTML=h;
    el("pcs-farm").onchange=function(){ PCS.farm=this.value; PCS.open={}; pcSheet({name:PCS.check}); };
    el("pcs-q").oninput=function(){ PCS.q=this.value; var pos=this.selectionStart; pcsDraw(); var i=el("pcs-q"); i.focus(); try{ i.setSelectionRange(pos,pos); }catch(e){} };
    box.querySelectorAll("[data-pcss]").forEach(function(th){ th.onclick=function(){ var k2=th.getAttribute("data-pcss");
      if(PCS.sort===k2) PCS.dir=-PCS.dir; else { PCS.sort=k2; PCS.dir=(k2==="employee_name"||k2==="employee"||k2==="farm"||k2==="employment_type")?1:-1; } pcsDraw(); }; });
    box.querySelectorAll("[data-pcsw]").forEach(function(tr){ tr.onclick=function(){ var e=tr.getAttribute("data-pcsw"); PCS.open[e]=!PCS.open[e]; pcsDraw(); }; });
    box.querySelectorAll("[data-pcsd]").forEach(function(b){ b.onclick=function(ev){ ev.stopPropagation(); pcsDecide(b); }; });
  }
  function pcsDays(w, canDecide){
    var h='<table><thead><tr><th>Date</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Activity</th><th>'+esc(TX("unit_singular","Block"))+'</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Base pay</th><th class="n">Holiday extra</th><th class="n">Amount</th><th>Holiday</th><th>Scan</th><th>Entered / approved</th><th></th></tr></thead><tbody>';
    w.days_of.forEach(function(x){
      var st=x.holiday_status||"", chip=x.holiday_name?'<span class="pc-chip'+(st==="Doubled"||st==="HR approved double"?' ok':(st==="No scan — not doubled"?' wait':''))+'">'+esc(x.holiday_name)+'</span> ':'';
      var dec=(canDecide && st==="No scan — not doubled")?
        '<button class="btn sm good" data-pcsd="approve" data-pcsr="'+esc(x.row)+'" data-pcse="'+esc(w.employee)+'">Approve double</button> '+
        '<button class="btn sm" data-pcsd="refuse" data-pcsr="'+esc(x.row)+'" data-pcse="'+esc(w.employee)+'">Refuse double</button>' :
        (x.holiday_decided_by?'<span class="pc-sub" title="'+esc(x.holiday_decision_note||"")+'">'+esc(st)+' by '+esc(x.holiday_decided_by)+'</span>':'');
      h+='<tr><td>'+esc(x.work_date)+'</td><td>'+esc(x.farm||"")+'</td><td><a href="/app/work-management-actuals/'+esc(x.actuals)+'" target="_blank" rel="noopener">'+esc(x.task_name||x.task||"")+'</a></td><td>'+esc(lbl(x.block||""))+'</td>'+
         '<td class="n">'+fmt(x.qty,2)+'</td><td class="n">'+fmt(x.rate,2)+'</td><td class="n m">'+money(x.base)+'</td><td class="n m">'+(x.holiday_extra?money(x.holiday_extra):'—')+'</td><td class="n m"><b>'+money(x.amount)+'</b></td>'+
         '<td>'+chip+esc(st&&st!=="Doubled"?st:(st?"Doubled":""))+'</td><td>'+(x.scan_in?esc(x.scan_in)+(x.scan_out?'–'+esc(x.scan_out):''):'<span style="color:#b45309">no scan</span>')+'</td>'+
         '<td style="font-size:11px">'+esc(x.entered_by||"")+(x.fm_approved_by?' · FM '+esc(x.fm_approved_by):'')+'</td><td>'+dec+'</td></tr>';
    });
    return h+'</tbody></table>';
  }
  function pcsDecide(b){
    var r=pcReason(); if(!r) return;
    var row=b.getAttribute("data-pcsr"), emp=b.getAttribute("data-pcse"), what=b.getAttribute("data-pcsd");
    b.disabled=true;
    pcsCall("work_management.pay_sheet.decide", {row:row, decision:what, note:r}, true).then(function(x){
      var w=(PCS.d.workers||[]).filter(function(v){ return v.employee===emp; })[0];
      if(w){ w.days_of=w.days_of.map(function(v){ return v.row===row?x:v; }); pcsWorkerTotals(w); }
      PCS.d.totals.no_scan_days=(PCS.d.workers||[]).reduce(function(a,v){ return a+(v.no_scan_days||0); },0);
      toast(what==="approve"?"Paid double: "+money(x.amount)+" (logged)":"Kept single: "+money(x.amount)+" (logged)");
      pcsDraw();
    }).catch(function(e){ b.disabled=false; toast(e.message,"bad"); });
  }

  // ── DUPLICATES, GROUPED by the assignments (or records) behind them ──
  function pcGroups(c, me){
    var box=el("pc-grp"); if(!box) return;
    call({action:"chk_dup_groups", check:c.name, farm:PC.farm||""}).then(function(d){
      var gs=d.groups||[]; if(!gs.length){ box.innerHTML=""; return; }
      var h='<div class="pc-sec">Duplicates by the work behind them ('+fmt(gs.length)+')</div><div class="pc-note">Usually a whole crew was put on two assignments. Decide once which one holds the days; every unpaid extra copy on the others is zeroed and logged.</div>';
      gs.forEach(function(g){
        var may=c.status!=="Sent"&&c.status!=="Cancelled"&&(g.owner==="HR"?me.hr:(me.hr||(me.fm_farms||[]).indexOf(g.owner)>=0));
        h+='<div class="pc-item" style="cursor:default"><b>'+fmt(g.workers)+' workers × '+fmt(g.days)+' day'+(g.days>1?'s':'')+'</b><span class="pc-sub">'+esc(g.from)+(g.to!==g.from?' → '+esc(g.to):'')+' · extra '+money(g.excess)+' · '+esc(g.owner)+'</span>';
        g.assignments.forEach(function(a){
          h+='<span class="pc-sub">'+esc(a)+' — '+esc((g.tasks||{})[a]||"")+' (created '+esc((g.created||{})[a]||"?")+')</span>'+
             (may?'<button class="btn sm good" data-pcgk="'+esc(g.key)+'" data-pcgv="'+esc(a)+'">Keep '+esc(a)+'</button>':'');
        });
        h+='</div>';
      });
      box.innerHTML=h;
      box.querySelectorAll("[data-pcgk]").forEach(function(b){ b.onclick=function(){
        var r=pcReason(); if(!r) return; b.disabled=true;
        call({action:"chk_dup_group_fix", check:c.name, key:b.getAttribute("data-pcgk"), keep:b.getAttribute("data-pcgv"), reason:r}, true).then(function(x){
          if(x.error){ toast(x.error,"bad"); b.disabled=false; return; } toast(fmt(x.zeroed)+" extra copies zeroed and logged"); openCheck(); });
      }; });
    }).catch(function(){ box.innerHTML=""; });
  }

  // ── ONE DUPLICATE DAY, OPENED UP: everything needed to judge which copy is real ──
  function pcDupDetail(c, me, emp, day){
    var m=el("pc-modal");
    if(!m){ m=document.createElement("div"); m.id="pc-modal"; m.style.cssText="position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:2000;display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:30px 12px"; (el("wpay")||document.body).appendChild(m); }
    m.innerHTML='<div style="background:#fff;border-radius:14px;max-width:1100px;width:100%;padding:18px" id="pc-mbody"><div class="loading">Loading…</div></div>';
    m.onclick=function(e){ if(e.target===m) m.remove(); };
    call({action:"chk_dup_detail", check:c.name, employee:emp, work_date:day}).then(function(d){
      var b=el("pc-mbody"); if(!b) return;
      if(d.error){ b.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      var w=d.worker||{}, dy=d.day||{}, cps=d.copies||[];
      var qsum=cps.reduce(function(a,x){ return a+(x.amount||0); },0);
      var h='<div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">'+esc(w.employee_name||emp)+' · '+esc(day)+'</h3><button class="btn sm" id="pc-mclose">Close</button></div>';
      h+='<div class="pc-farms" style="margin-top:10px">'+
         '<div class="pc-farm"><div class="pc-n"><b>Worker</b><br>'+esc(w.employee)+' · '+esc(w.designation||"")+'<br>'+esc(w.employment_type||"")+' · '+esc(w.farm||"")+' · '+esc(w.status||"")+'</div></div>'+
         '<div class="pc-farm"><div class="pc-n"><b>That day on site</b><br>Attendance: '+esc(dy.attendance||"none")+'<br>Scans: '+((dy.scans||[]).map(function(s){ return esc(s.time)+(s.type?' '+esc(s.type):'')+(s.device?' ('+esc(s.device)+')':''); }).join(", ")||"none")+'</div></div>'+
         '<div class="pc-farm"><div class="pc-n"><b>Recorded</b><br>'+fmt(cps.length)+' records · '+money(qsum)+'<br>extra beyond one: '+money(d.excess)+'</div></div></div>';
      h+='<div class="pc-farms">';
      cps.forEach(function(x){
        var flag=function(t){ return '<div style="color:#b91c1c;font-size:11.5px">⚑ '+esc(t)+'</div>'; };
        var paid=x.paid?'paid '+esc(x.payment_ref||""):(x.payment_ref?'in run '+esc(x.payment_ref):'not paid yet');
        h+='<div class="pc-farm" style="'+(x.keep?'border:2px solid #f59e0b':'')+'"><h4>'+esc(x.doc)+(x.keep?'<span class="pc-chip wait">suggested keep</span>':'')+'</h4><div class="pc-n">'+
           '<b>'+esc(x.task_name||x.task||"")+'</b> · '+esc(x.block||"")+'<br>'+
           'Assignment '+esc(x.assignment||"—")+': '+esc(x.asg_from||"")+' → '+esc(x.asg_to||"")+'<br>created '+esc(x.asg_created||"")+' by '+esc(x.asg_by||"")+
           (x.backdated?flag("assignment created long after it started"):'')+
           '<br>On the crew: '+((x.window||[]).map(function(v){ return esc(v.start)+' → '+esc(v.left||"…")+' ('+esc(v.status)+')'; }).join("; ")||"—")+
           '<br>Entered '+esc(x.entered_at||"")+' by '+esc(x.entered_by||"")+(x.late_days>14?flag("entered "+x.late_days+" days after the work"):'')+
           '<br>FM '+esc(x.fm||"—")+' · HR '+esc(x.hr||"—")+' · GM '+esc(x.gm||"—")+(x.self_approved?flag("approved by the person who entered it"):'')+((!x.fm||!x.hr)?flag("an approval step is missing"):'')+
           '<br>Team leader: '+esc(x.team_leader||"—")+
           '<br>'+fmt(x.qty,2)+' '+esc(x.pay_basis||"")+' · '+fmt(x.hours,1)+' h · rate '+fmt(x.rate,3)+' · <b>'+money(x.amount)+'</b>'+
           '<br>'+paid+
           '<br>Plan: '+fmt(x.plan_done,1)+' of '+fmt(x.plan_qty,1)+' delivered → '+fmt(x.plan_after_zero,1)+' if this copy is zeroed'+
           '</div>'+((x.paid||x.payment_ref)?'':'<div class="pc-bar"><button class="btn sm good" data-pckeep="'+esc(x.row)+'">Keep this one</button></div>')+'</div>';
      });
      h+='</div><div class="pc-sec">Their days around it</div><div class="pc-bar">';
      (d.around||[]).forEach(function(a){
        h+='<span class="pc-chip'+(a.records.length>1?' bad':'')+'" title="'+esc(a.records.map(function(r){ return r.doc+" "+(r.task_name||""); }).join(", "))+'">'+esc(a.date.slice(5))+' · '+(a.records.length?a.records.map(function(r){ return esc((r.task_name||r.task||"").slice(0,18)); }).join(" + "):'—')+'</span>';
      });
      h+='</div><div class="pc-bar"><select id="pc-mwhy" class="pc-reason" style="flex:0 0 auto"><option>Entered twice by mistake</option><option>Backdated assignment</option><option>Worker moved mid-day</option><option>Other</option></select><input id="pc-mnote" class="pc-reason" placeholder="Note (logged)"></div>';
      b.innerHTML=h;
      el("pc-mclose").onclick=function(){ m.remove(); };
      b.querySelectorAll("[data-pckeep]").forEach(function(k){ k.onclick=function(){
        var why=el("pc-mwhy").value+(el("pc-mnote").value?": "+el("pc-mnote").value:"");
        k.disabled=true;
        call({action:"chk_fix_dup", check:c.name, keep_row:k.getAttribute("data-pckeep"), reason:why}, true).then(function(x){
          if(x.error){ toast(x.error,"bad"); k.disabled=false; return; } toast(fmt(x.zeroed)+" other copies zeroed and logged"); m.remove(); openCheck(); });
      }; });
    }).catch(function(e){ var b=el("pc-mbody"); if(b) b.innerHTML='<div class="empty">Could not load: '+esc(e.message)+'</div>'; });
  }

  function renderCheck(d){
    var box=el("pc-open"), c=d.check, me=d.me||{}, fm=me.fm_farms||[];
    var h='<div class="sech">'+esc(c.name)+' · '+pcDates(c)+' '+pcChip(c.status)+'</div><div class="pc-steps">';
    var at=PC_STEPS.indexOf(c.status);
    PC_STEPS.forEach(function(s,i){ h+='<span class="pc-step'+(c.status==="Cancelled"?'':(i<at?' done':(i===at?' now':'')))+'">'+esc(s)+'</span>'; });
    h+='</div>';
    if(c.sent_back_reason && c.status==="Farm Review") h+='<div class="pc-back"><b>Sent back</b> by '+esc(c.sent_back_by)+' ('+esc(String(c.sent_back_at||"").slice(0,16))+'): '+esc(c.sent_back_reason)+'</div>';
    h+='<div class="pc-farms">';
    (d.farms||[]).forEach(function(f){
      var can=c.status==="Farm Review" && f.status!=="Approved" && (me.gm || (me.approve_farms||fm).indexOf(f.farm)>=0);
      var clean=!f.dups && !f.unfinished && !(d.absent_blocks && f.absent_paid) && !f.open_issues;
      h+='<div class="pc-farm"><h4>'+esc(f.farm)+pcChip(f.status)+'</h4><div class="pc-n">'+
         '<b>'+fmt(f.worker_days)+'</b> worker-days · <b>'+money(f.amount)+'</b><br>'+
         'Duplicate days: <b class="'+(f.dups?'bad':'')+'">'+fmt(f.dups)+'</b> · Unfinished: <b class="'+(f.unfinished?'bad':'')+'">'+fmt(f.unfinished)+'</b>'+
         (f.absent_paid?'<br>Paid on a marked-Absent day: <b class="bad">'+fmt(f.absent_paid)+'</b> '+(d.absent_blocks?'(must be fixed before approval)':'(check, not blocking)'):'')+
         (f.open_issues?'<br>Issues to fix or acknowledge: <b class="bad">'+fmt(f.open_issues)+'</b> (see Issues to clear, below)':'')+
         (f.approved_by?'<br>Approved by '+esc(f.approved_by)+' '+esc(String(f.approved_at||"").slice(0,16)):'')+'</div>'+
         '<div class="pc-bar"><button class="btn sm" data-pcf="'+esc(f.farm)+'">Show '+esc(f.farm)+'</button>'+
         (can?'<button class="btn sm good" data-pca="'+esc(f.farm)+'"'+(clean?'':' disabled title="Fix its duplicate days, unfinished records, pay on Absent days and open issues first"')+'>Approve '+esc(f.farm)+'</button>':'')+'</div></div>';
    });
    h+='</div>';
    if((d.excused||[]).length){
      // "no work given" reasons: for HR and the GM to see, never blocking
      var exTot=0, exBy={};
      d.excused.forEach(function(x){ exTot+=x.n; (exBy[x.farm]=exBy[x.farm]||[]).push(esc(x.reason)+' <b>'+fmt(x.n)+'</b> <span style="opacity:.6">('+esc(x.marked_by||"")+')</span>'); });
      h+='<div class="pc-note"><b>No work given: '+fmt(exTot)+' day(s)</b> where a task worker was present but the farm said there was no work. '+
         Object.keys(exBy).map(function(f){ return '<br>'+esc(f)+': '+exBy[f].join(' · '); }).join('')+'</div>';
    }
    if(d.hr_dups) h+='<div class="pc-note"><b>'+fmt(d.hr_dups)+' duplicate day(s) cross two farms.</b> HR fixes these; they do not hold up a farm manager.</div>';
    // the action bar: a reason box shared by every action that needs one
    var acts='';
    if(c.status==="HR Review" && me.hr) acts+='<button class="btn good" id="pc-hr">HR approve</button>';
    if(c.status==="GM Review" && (me.gm||me.gm_si)) acts+='<button class="btn good" id="pc-gm">GM approve</button>';
    if(c.status==="Approved" && me.can_send) acts+='<button class="btn pay" id="pc-send">Send to payroll</button>';
    if(c.status==="Approved" && me.hr) acts+='<button class="btn" id="pc-close" title="Some days went to payroll and the rest cannot: take the rest out for a top-up check">Close as sent</button>';
    var reviewer=me.hr || (d.farms||[]).some(function(f){ return (me.approve_farms||fm).indexOf(f.farm)>=0; });
    if(c.status!=="Sent" && c.status!=="Cancelled" && reviewer) acts+='<button class="btn" id="pc-back">Send back</button>';
    if(c.status!=="Sent" && c.status!=="Cancelled" && me.hr) acts+='<button class="btn" id="pc-cancel">Cancel check</button>';
    h+='<div class="pc-bar"><input class="pc-reason" id="pc-reason" placeholder="Reason (needed to fix a duplicate, send back, cancel or delete)">'+acts+'</div>';
    // duplicates
    var dups=(d.duplicates||[]).filter(function(x){ return !x.paid_twice; });
    var twice=(d.duplicates||[]).filter(function(x){ return x.paid_twice; });
    // Issues to clear, or the Pay sheet: every worker's pay in this check
    h+='<div class="pc-bar"><button class="btn sm'+(PCS.tab!=="sheet"?' solid':'')+'" data-pct="iss">Issues</button>'+
       '<button class="btn sm'+(PCS.tab==="sheet"?' solid':'')+'" data-pct="sheet">Pay sheet</button></div>';
    h+='<div id="pc-iss"'+(PCS.tab==="sheet"?' style="display:none"':'')+'></div><div id="pc-sheet"'+(PCS.tab==="sheet"?'':' style="display:none"')+'></div><div id="pc-grp"></div>';
    h+='<div class="pc-sec">Duplicate days'+(PC.farm?' · '+esc(PC.farm):'')+' ('+fmt(dups.length)+')'+(PC.farm?' <a href="#" id="pc-allfarms">show all</a>':'')+'</div>';
    if(!dups.length) h+='<div class="pc-note">None — every worker has at most one payable record per day here.</div>';
    else{
      var fixFarm=PC.farm || (fm.length===1?fm[0]:"");
      if(c.status!=="Sent" && c.status!=="Cancelled" && ((fixFarm && (me.hr||fm.indexOf(fixFarm)>=0)) || me.hr))
        h+='<div class="pc-bar"><button class="btn sm" id="pc-fixall">Zero every extra copy'+(fixFarm?' on '+esc(fixFarm):' (all farms)')+'</button><span class="pc-sub" style="font-size:11px;color:var(--mute)">Keeps the copy marked ★: the one recorded first (a backdated copy is never picked), or the one already paid.</span></div>';
      h+='<div class="tablewrap"><div class="tablescroll"><table><thead><tr><th>Worker</th><th>Date</th><th>Fix by</th><th>Records</th><th class="n">Extra</th></tr></thead><tbody>';
      dups.forEach(function(x){
        var cp=x.copies.map(function(k){
          var keep=k.row===x.keep, paid=+k.paid, inRun=!paid&&k.payment_ref;
          var mayZero=!keep && !paid && !inRun && c.status!=="Sent" && c.status!=="Cancelled" &&
                      (x.owner==="HR" ? me.hr : (me.hr || fm.indexOf(x.owner)>=0));
          return '<div class="pc-copy'+(keep?' keep':'')+'">'+(keep?'★ ':'')+esc(k.doc)+' · '+esc(taskName(k.task))+' · '+esc(k.farm)+' · '+esc(k.state==="CONFIRMED"?"Confirmed":k.state)+
                 ' · '+money(k.amount)+(paid?' · <span class="pc-chip ok">paid '+esc(k.payment_ref||"")+'</span>':'')+
                 (inRun?' · <span class="pc-chip wait">in run '+esc(k.payment_ref)+' — withdraw it on Awaiting accounts to zero</span>':'')+
                 (mayZero?' <button class="btn sm" data-pcz="'+esc(k.row)+'">Zero this</button>':'')+'</div>';
        }).join("");
        h+='<tr><td>'+esc(x.employee_name||x.employee)+'<div class="pc-sub" style="font-size:10.5px;color:var(--mute)">'+esc(x.employee)+'</div><button class="btn sm" data-pcv="'+esc(x.employee)+'|'+esc(x.work_date)+'">View</button></td><td>'+esc(x.work_date)+'</td><td>'+esc(x.owner)+'</td><td>'+cp+'</td><td class="n m">'+money(x.excess)+'</td></tr>';
      });
      h+='</tbody></table></div></div>';
      if((d.duplicates_total||0)>(d.duplicates||[]).length) h+='<div class="pc-note">Showing the first '+fmt((d.duplicates||[]).length)+' of '+fmt(d.duplicates_total)+'. Fix these and the rest load.</div>';
    }
    // unfinished
    var uf=d.unfinished||[];
    h+='<div class="pc-sec">Unfinished records ('+fmt(uf.length)+')</div>';
    if(!uf.length) h+='<div class="pc-note">None — nothing in these dates is still a draft, rejected or being approved.</div>';
    else{
      h+='<div class="tablewrap"><div class="tablescroll"><table><thead><tr><th>Record</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Activity</th><th>State</th><th>Entered by</th><th>Dates</th><th></th></tr></thead><tbody>';
      uf.forEach(function(u){
        var mine=me.gm || fm.indexOf(u.farm)>=0, btn='';
        if(mine && u.workflow_state==="Draft") btn='<button class="btn sm" data-pcn="'+esc(u.name)+'">Remind clerk</button>';
        if(mine && u.workflow_state==="Rejected") btn='<button class="btn sm" data-pcd="'+esc(u.name)+'">Delete (logged)</button>';
        if(u.workflow_state.indexOf("Pending")===0) btn='<span class="pc-sub" style="font-size:11px;color:var(--mute)">approve or reject it on Actuals</span>';
        h+='<tr><td><a href="/work-actuals" target="_blank" rel="noopener">'+esc(u.name)+'</a></td><td>'+esc(u.farm)+'</td><td>'+esc(u.task_name||taskName(u.task))+'</td><td>'+pcChip(u.workflow_state)+'</td><td>'+esc(u.entered_by||"")+'</td><td>'+esc(u.from_date)+' → '+esc(u.to_date)+'</td><td>'+btn+'</td></tr>';
      });
      h+='</tbody></table></div></div>';
    }
    // audit history for this check
    var fx=d.fixes||[];
    h+='<div class="pc-sec">Audit log ('+fmt(fx.length)+')</div>';
    if(twice.length) h+='<div class="pc-note"><b>'+fmt(twice.length)+' worker-day(s) in these dates were already paid twice</b> ('+money(twice.reduce(function(a,x){ return a+(x.excess||0); },0))+'). Recorded below; nothing is recovered here — management decides.</div>';
    if(!fx.length) h+='<div class="pc-note">Nothing fixed yet.</div>';
    else{
      h+='<div class="tablewrap"><div class="tablescroll"><table><thead><tr><th>When</th><th>Kind</th><th>Worker</th><th>Date</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Kept</th><th>Zeroed / paid again</th><th class="n">Amount</th><th>By</th><th>Reason</th></tr></thead><tbody>';
      fx.forEach(function(x){
        h+='<tr><td>'+esc(String(x.fixed_at||"").slice(0,16))+'</td><td>'+pcChip(x.kind)+'</td><td>'+esc(x.employee_name||x.employee)+'</td><td>'+esc(x.work_date)+'</td><td>'+esc(x.farm||"")+'</td><td>'+esc(x.kept_actuals||"")+'</td><td>'+esc(x.zeroed_actuals||"")+(x.payments?' ('+esc(x.payments)+')':'')+'</td><td class="n m">'+money(x.amount_before)+'</td><td>'+esc(x.fixed_by||"")+'</td><td>'+esc(x.reason||"")+'</td></tr>';
      });
      h+='</tbody></table></div></div>';
    }
    box.innerHTML=h;
    box.querySelectorAll("[data-pcf]").forEach(function(b){ b.onclick=function(){ PC.farm=b.getAttribute("data-pcf"); openCheck(); }; });
    box.querySelectorAll("[data-pcv]").forEach(function(b){ b.onclick=function(){ var p=b.getAttribute("data-pcv").split("|"); pcDupDetail(c, me, p[0], p[1]); }; });
    pcIssues(c, me); pcGroups(c, me);
    if(PCS.tab==="sheet") pcSheet(c);
    box.querySelectorAll("[data-pct]").forEach(function(b){ b.onclick=function(){
      PCS.tab=b.getAttribute("data-pct");
      box.querySelectorAll("[data-pct]").forEach(function(o){ o.classList.toggle("solid", o===b); });
      el("pc-iss").style.display=PCS.tab==="sheet"?"none":""; el("pc-sheet").style.display=PCS.tab==="sheet"?"":"none";
      if(PCS.tab==="sheet") pcSheet(c);
    }; });
    if(el("pc-allfarms")) el("pc-allfarms").onclick=function(e){ e.preventDefault(); PC.farm=""; openCheck(); };
    box.querySelectorAll("[data-pca]").forEach(function(b){ b.onclick=function(){ b.disabled=true;
      pcDo({action:"chk_farm_approve", farm:b.getAttribute("data-pca")}, b.getAttribute("data-pca")+" approved"); }; });
    box.querySelectorAll("[data-pcz]").forEach(function(b){ b.onclick=function(){ var r=pcReason(); if(!r) return; b.disabled=true;
      pcDo({action:"chk_fix_dup", zero_row:b.getAttribute("data-pcz"), reason:r}, "Duplicate day zeroed and logged"); }; });
    if(el("pc-fixall")) el("pc-fixall").onclick=function(){ var r=pcReason(); if(!r) return; this.disabled=true;
      var f=PC.farm || (fm.length===1?fm[0]:"");
      pcDo({action:"chk_fix_dup", all:1, farm:f, reason:r}, "Extra copies zeroed and logged"); };
    if(el("pc-hr")) el("pc-hr").onclick=function(){ this.disabled=true; pcDo({action:"chk_hr_approve"}, "Approved for the GM", this); };
    if(el("pc-gm")) el("pc-gm").onclick=function(){ this.disabled=true; pcDo({action:"chk_gm_approve"}, "Approved: HR can send it to payroll", this); };
    if(el("pc-back")) el("pc-back").onclick=function(){ var r=pcReason(); if(!r) return; this.disabled=true; pcDo({action:"chk_send_back", reason:r}, "Sent back to the farm managers"); };
    if(el("pc-close")) el("pc-close").onclick=function(){ var r=pcReason(); if(!r) return; this.disabled=true; pcDo({action:"chk_close_sent", reason:r}, "Closed: unsent days released for a top-up check"); };
    if(el("pc-cancel")) el("pc-cancel").onclick=function(){ var r=pcReason(); if(!r) return; this.disabled=true; pcDo({action:"chk_cancel", reason:r}, "Check cancelled"); };
    if(el("pc-send")) el("pc-send").onclick=function(){
      // the Pay workers tab sends; with the gate on, only this check's days are payable there
      pwSetMode(true);
      if(el("pf-from-v")) el("pf-from-v").value=c.period_from;
      if(el("pf-to-v")) el("pf-to-v").value=c.period_to;
      el("pf-from").value=c.period_from; el("pf-to").value=c.period_to;
      showTab("build");
      toast("Showing "+c.period_from+" → "+c.period_to+": review and send as usual");
    };
    box.querySelectorAll("[data-pcn]").forEach(function(b){ b.onclick=function(){ b.disabled=true;
      call({action:"ws_notify", name:b.getAttribute("data-pcn")}, true, "wm_actuals").then(function(r){
        if(r.error){ toast(r.error,"bad"); b.disabled=false; return; } toast("Reminder sent to "+r.sent_to); }); }; });
    box.querySelectorAll("[data-pcd]").forEach(function(b){ b.onclick=function(){ var r=pcReason(); if(!r) return; b.disabled=true;
      call({action:"ws_delete_rejected", name:b.getAttribute("data-pcd"), reason:r}, true, "wm_actuals").then(function(x){
        if(x.error){ toast(x.error,"bad"); b.disabled=false; return; } toast(x.deleted+" deleted; logged as "+x.log); openCheck(); }); }; });
  }

  function init(){
    var names = taskNamesReady();
    // the pay window is a WEEK; default to the most recent completed one
    pwApply(pwLatestCompleteStart(), false);

    // tabs
    document.querySelectorAll("#pay-tabs button").forEach(function(b){
      b.onclick=function(){ showTab(b.getAttribute("data-tab")); };
    });

    // build filters
    el("pf-apply").onclick=loadPayable;
    if(el("pw-prev")) el("pw-prev").onclick=function(){ pwStep(-1); };
    if(el("pw-next")) el("pw-next").onclick=function(){ pwStep(1); };
    if(el("pw-latest")) el("pw-latest").onclick=function(){ pwApply(pwLatestCompleteStart()); };
    if(el("pw-mode")) el("pw-mode").onclick=function(){ pwSetMode(!PW.custom); };
    if(el("pw-apply-range")) el("pw-apply-range").onclick=pwApplyRange;
    el("pf-reset").onclick=function(){
      pwSetMode(false);
      pwApply(pwLatestCompleteStart(), false);
      el("pf-search").value="";
      ST.activeFarms={};
      loadPayable();
    };
    el("pf-search").addEventListener("input", function(){ if(ST.workers.length) renderPayable({}); });

    // issues tab: default range matches whatever the Pay workers tab is showing
    seedIssuesDefaults();
    if(el("is-apply")) el("is-apply").onclick=loadIssues;
    if(el("is-reset")) el("is-reset").onclick=function(){
      seedIssuesDefaults(true);
      ISQ.farms={};
      loadIssues();
    };

    // dock
    if(el("dk-clear")) el("dk-clear").onclick=clearPicks;
    if(el("dk-create")) el("dk-create").onclick=createRun;

    wireModalsBackdrop();

    // roles (gate mark-paid) then first load
    call({ action:"pay_roles" }).then(function(d){
      ST.isAccounts=!!d.is_accounts;
      ST.canSend=!!d.can_send;
      el("pay-who").textContent=(d.user||"")+(d.is_accounts?" · accounts":"");
      ST.allowRange=!!d.allow_day_range;
      ST.maxSpan=d.max_span_days||31;
      pwRangeHint();
      if(d.week_ends_on && d.week_ends_on!==PW.endsOn){
        PW.endsOn=d.week_ends_on;                 // re-anchor to the configured boundary
        pwApply(pwLatestCompleteStart(), false);
      }
    }).catch(function(){}).then(function(){
      return names;       // nothing renders a task label until the map is in
    }).then(function(){
      refreshAccountsCount();
      loadIssues();       // seeds the Issues tab badge even before it's opened
      pcBadge();          // payroll checks waiting on this person
      showTab("build");
    });
  }

  if(document.readyState==="loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();