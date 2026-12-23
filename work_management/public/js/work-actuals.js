(function(){
  var ST = { asg:null, detail:null, cells:{}, hours:{}, roles:null };

  function csrf(){
    // Robust CSRF lookup: frappe global, then boot, then the meta tag Frappe injects.
    try{
      if(typeof frappe!=="undefined"){
        if(frappe.csrf_token) return frappe.csrf_token;
        if(frappe.boot && frappe.boot.csrf_token) return frappe.boot.csrf_token;
      }
    }catch(e){}
    var m=document.querySelector('meta[name="csrf_token"]');
    if(m && m.getAttribute("content")) return m.getAttribute("content");
    return "";
  }
  // Frappe answers a validation failure with HTTP 417 and puts the reason in the
  // body -- as _server_messages, or exception, or exc_type. Throwing "HTTP 417" and
  // letting the caller print "Failed to save" discarded exactly the sentence the
  // person needed, and left every refusal looking like the same anonymous failure.
  // Kept identical to serverMessage() in work-planner.js.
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
    // `method` names another screen's script, the way work-planner.js does it --
    // needed only for wm_dashboard's task_names map, which no other script serves.
    var ep="/api/method/"+(method||"wm_actuals");
    var writes={act_submit:1,act_fm_approve:1,act_hr_approve:1,act_gm_approve:1,act_reject:1,a_substitute:1,a_release:1,a_add_crew:1,act_close_confirm:1,act_close_request:1,act_close_reject:1,act_reopen:1,od_request:1,od_decide:1,ws_notify:1,ws_delete_rejected:1,act_delete:1,
      mw_excuse:1,mw_unexcuse:1,mw_approve:1,mw_send_back:1,mw_ask_hr:1};
    var isWrite=writes[args.action]===1;
    var p=new URLSearchParams();
    for(var k in args){ if(args[k]!==undefined && args[k]!==null) p.append(k,args[k]); }
    var token=csrf();
    if(!isWrite){
      return fetch(ep+"?"+p.toString(),{method:"GET",headers:{"Accept":"application/json","X-Frappe-CSRF-Token":token},credentials:"same-origin"})
        .then(readOr).then(function(j){return j.message||{};});
    }
    return fetch(ep,{method:"POST",
      headers:{"Content-Type":"application/x-www-form-urlencoded","X-Frappe-CSRF-Token":token,"Accept":"application/json"},
      body:p.toString(),credentials:"same-origin"}).then(readOr).then(function(j){return j.message||{};});
  }
  function fmt(n,d){ if(n==null||isNaN(n)) return "—"; return Number(n).toLocaleString("en-KE",{minimumFractionDigits:d||0,maximumFractionDigits:d||0}); }
  function esc(v){ return (v==null?"":String(v)).replace(/[&<>"]/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;"}[c];}); }
  // What a task is CALLED, not what it is filed under. Every read here hands back
  // a Task docname, and on a site whose Task autoname is a series that docname is
  // `TASK-2026-00131` -- which is what this screen was printing. wm_dashboard's
  // task_names action returns {docname: subject}; the fallback is the docname, so
  // a site whose tasks are named by subject looks exactly as it did.
  var TASK_NAMES={};
  function taskName(t){ return (t && TASK_NAMES[t]) || t || ""; }
  // hourly tasks: the weekend days on which N hours worked are paid as a full
  // weekday (Work Management Settings, hourly full day Saturday / Sunday)
  function hourlyWeekendHint(a){
    var f=a.hourly_full_day||{}, wk=Number(f.weekday||8), parts=[];
    if(Number(a.daily_target||0)>wk) return '';   // long shifts (12 h guards) are paid as typed
    [["Saturday",f.saturday],["Sunday",f.sunday]].forEach(function(x){
      var h=Number(x[1]||0); if(h>0 && h<wk) parts.push(x[0]+" "+h+" hours");
    });
    if(!parts.length) return '';
    return '<span style="color:#1d4ed8"><b>Hourly task:</b> on the weekend type the hours worked — '+parts.join(", ")+' is a full day and is paid as '+wk+'</span>';
  }
  // what the server will save for a quantity typed on that date (see act_submit): on
  // an hourly task a short weekend day counts as a weekday's hours. Without it the
  // target never looked reached and Submit stayed grey.
  function paidQty(a, iso, q){
    var f=a.hourly_full_day||{}, wk=Number(f.weekday||8), wd=new Date(iso+"T00:00:00").getDay();
    var full=wd===6?Number(f.saturday||0):wd===0?Number(f.sunday||0):0;
    if(!a.hourly || !(full>0) || full>=wk || Number(a.daily_target||0)>wk) return q;
    return Math.max(q, Math.min(Math.round(q*wk/full*100)/100, wk));
  }
  // HOW LONG A DAY IS, for pre-filling the hours box. Mirrors
  // work_management/split_day.py: Saturday is short and Sunday is not, which is
  // the shape these farms work. The model comes from the server so a site that
  // works a six-hour Friday is not arguing with a number compiled in here.
  function stdHours(iso, model){
    model = model || {};
    var d = new Date(iso + "T00:00:00");
    var wd = d.getDay();                        // 0 Sunday .. 6 Saturday
    if(wd === 6) return Number(model.saturday || 6);
    if(wd === 0) return Number(model.sunday   || 8);
    return Number(model.weekday || 8);
  }
  // What this installation calls the levels. Falls back to the shipped wording
  // so the screen still reads correctly if the template has not loaded.
  var TXN = (window.WM_TAXONOMY || {});
  function TX(key, fallback) { return TXN[key] || fallback; }
  function lbl(w){ return (w||"").replace(" - KL",""); }
  function blocksLbl(obj){ var a=(obj&&obj.blocks)||null; if(a&&a.length){ var o=[]; for(var i=0;i<a.length;i++){ o.push(lbl(a[i])); } return o.join(", "); } return lbl(obj&&obj.block_section); }
  function el(id){ return document.getElementById(id); }
  function toast(m){ var t=el("ac-toast"); t.textContent=m; t.classList.add("show"); setTimeout(function(){t.classList.remove("show");},2400); }
  // WHO IS PAID PER TASK. The row carries the answer; the server works it out from
  // Settings with the same test payment uses -- see api/actuals.py. Deciding it here
  // from employment_type, as this did, disagreed with payment on every site that
  // names its task workers by designation or category instead: all of them read as
  // salaried, so their work went unpriced and swap and release vanished from the grid.
  function isTaskWorker(row){ return !!(row && Number(row.is_task_worker)); }
  // active window: replacement open from start_date; outgoing(Left) open up to & incl left_date
  function offDay(w, iso){
    var offs=w.off_dates||[];
    for(var i=0;i<offs.length;i++){ if(offs[i]===iso) return true; }
    return false;
  }
  // rest days lock the grid only while Settings "att_block_off" is on; until
  // the roles have loaded, assume it is (the old behaviour)
  function offBlocks(){ return !(ST.roles && ST.roles.att_block_off===0); }
  // the latest off-day request for this worker and date, or null
  function odReq(w, iso){ return (w.off_requests||{})[iso] || null; }
  function odApproved(w, iso){ var r=odReq(w, iso); return !!(r && r.status==="Approved"); }
  function leaveDay(w, iso){
    var lv=w.leave_dates||[];
    for(var i=0;i<lv.length;i++){ if(lv[i]===iso) return true; }
    return false;
  }
  function leavePendingDay(w, iso){
    var lv=w.leave_pending_dates||[];
    for(var i=0;i<lv.length;i++){ if(lv[i]===iso) return true; }
    return false;
  }
  function cellActive(w, iso){
    var st=(w.status||"Active");
    if(w.start_date && iso < w.start_date) return false;   // replacement not started yet
    if(st==="Left" && w.left_date && iso > w.left_date) return false;  // left worker, after last day
    // rest day / holiday, unless approved -- only while Settings blocks them (att_block_off)
    if(offBlocks() && offDay(w, iso) && !odApproved(w, iso)) return false;
    if(leaveDay(w, iso)) return false; // approved leave blocks entry
    return true;
  }
  function workerActiveLabel(w){
    var st=(w.status||"Active");
    if(st==="Left") return "left "+(w.left_date||"");
    if(w.start_date) return "from "+w.start_date;
    return "";
  }
  function pad(n){ return (n<10?"0":"")+n; }
  function daysBetween(from,to){
    var out=[]; if(!from||!to) return out;
    var d=new Date(from+"T00:00:00"), e=new Date(to+"T00:00:00");
    var guard=0;
    while(d<=e && guard<400){ out.push(d.getFullYear()+"-"+pad(d.getMonth()+1)+"-"+pad(d.getDate())); d.setDate(d.getDate()+1); guard++; }
    return out;
  }
  function dowShort(iso){ var d=new Date(iso+"T00:00:00"); return ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][d.getDay()]; }
  function dnum(iso){ return parseInt(iso.slice(8,10),10); }
  function monLabel(iso){ var d=new Date(iso+"T00:00:00"); return ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()]; }

  function buildTabs(){
    var tabs=[["enter","Enter Actuals"],["acmine","My Actuals"],["acrej","Rejected"],["acappr","Approvals"],["missing","Missing work"]];
    var wsm=ST.ws||{};
    if(wsm.available && (wsm.view_farms||[]).length){ tabs.push(["hist","History"]); }
    var nav=el("ac-tabs"); nav.innerHTML="";
    tabs.forEach(function(t){
      var b=document.createElement("button"); b.textContent=t[1]; b.setAttribute("data-tab",t[0]);
      b.onclick=function(){ showTab(t[0]); }; nav.appendChild(b);
    });
    showTab("enter");
  }
  function showTab(name){
    if(name==="missing") loadMissing();
    ["enter","acmine","acrej","acappr","missing","hist"].forEach(function(n){ var p=el("p-"+n); if(p) p.classList.toggle("on",n===name); });
    document.querySelectorAll("#ac-tabs button").forEach(function(b){ b.setAttribute("aria-selected",b.getAttribute("data-tab")===name); });
    if(name==="acmine") loadMine();
    if(name==="acrej") loadRejected();
    if(name==="acappr") renderApprovals();
    if(name==="hist") loadHistory();
  }
  function apprQueues(){
    var r=ST.roles||{}, q=[];
    if(r.is_farm_manager) q.push({key:"fm",label:"Farm Manager",stage:"Pending Farm Manager",action:"act_fm_approve"});
    if(r.is_hr_head) q.push({key:"hr",label:"HR Head",stage:"Pending HR Head",action:"act_hr_approve"});
    q.push({key:"gm",label:"GM",stage:"Pending GM",action:"act_gm_approve"});
    if(r.off_day_requests && (r.is_farm_manager || r.is_gm)) q.push({key:"offday",label:"Off-day Requests"});
    if(r.is_gm || r.is_farm_manager) q.push({key:"close",label:"Close Requests"});
    if(r.is_gm) q.push({key:"closed",label:"Closed Plans"});
    return q;
  }
  function renderApprovals(){
    var queues=apprQueues();
    var ok=false, i;
    for(i=0;i<queues.length;i++){ if(queues[i].key===ST._apprKey) ok=true; }
    if(!ok) ST._apprKey=queues[0].key;
    var bar=el("ac-appr-subtabs");
    if(bar){
      var h="";
      queues.forEach(function(q){ h+='<button type="button" class="subtab'+(q.key===ST._apprKey?" on":"")+'" data-sub="'+q.key+'">'+q.label+'</button>'; });
      bar.innerHTML=h;
      bar.querySelectorAll("[data-sub]").forEach(function(b){ b.onclick=function(){ ST._apprKey=b.getAttribute("data-sub"); renderApprovals(); }; });
    }
    var q=null;
    for(i=0;i<queues.length;i++){ if(queues[i].key===ST._apprKey) q=queues[i]; }
    if(q && q.key==="offday") loadOffDayRequests();
    else if(q && q.key==="close") loadCloseRequests();
    else if(q && q.key==="closed") loadClosedPlans();
    else if(q) loadStage("acappr-body", q.stage, q.action);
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
  // ---- inline row expansion: click any row for full detail ----
  function rowFigs(pairs){
    var h='<div class="dv-figs">';
    pairs.forEach(function(p){ if(p[1]==null||p[1]==="") return; h+='<div class="dv-fig"><span>'+p[0]+'</span><b>'+p[1]+'</b></div>'; });
    return h+'</div>';
  }
  function deskA(label, route, name){
    if(!name) return "";
    return '<a class="dv-desk" style="margin-left:0" target="_blank" href="/app/'+route+'/'+encodeURIComponent(name)+'">'+label+' ↗</a>';
  }
  function wireExpand(body, colspan, detailFor){
    body.querySelectorAll("tr[data-x]").forEach(function(tr){
      tr.style.cursor="pointer";
      tr.onclick=function(ev){
        var t=ev.target;
        while(t && t!==tr){ if(t.tagName==="BUTTON"||t.tagName==="A"||t.tagName==="INPUT"||t.tagName==="SELECT"||(t.classList&&t.classList.contains("editlink"))) return; t=t.parentNode; }
        var nx=tr.nextElementSibling;
        var open=nx && nx.classList.contains("xd");
        body.querySelectorAll("tr.xd").forEach(function(x){ x.parentNode.removeChild(x); });
        if(open) return;
        var d=document.createElement("tr"); d.className="xd";
        d.innerHTML='<td colspan="'+colspan+'" style="white-space:normal;background:var(--wash);padding:0"><div class="dv" style="margin:8px 10px;box-shadow:none">'+detailFor(tr.getAttribute("data-x"))+'</div></td>';
        tr.parentNode.insertBefore(d, tr.nextSibling);
      };
    });
  }
  function resumeActual(asg){
    if(!asg) return;
    showTab("enter");
    var sel=el("ac-asg"); if(sel) sel.value=asg;
    onAsg(asg);
    renderAsgList();
    toast("Resuming — adjust quantities and resubmit");
  }

  function initEnter(){
    el("ac-asg").onchange=onAsg;
    ["ac-f-farm","ac-f-task","ac-f-pct","ac-f-from","ac-f-to"].forEach(function(id){ var e=el(id); if(e) e.onchange=renderAsgList; });
    ["ac-f-block","ac-f-q"].forEach(function(id){ var e=el(id); if(e) e.oninput=renderAsgList; });
    var clr=el("ac-f-clear");
    if(clr) clr.onclick=function(){
      ["ac-f-farm","ac-f-task","ac-f-pct","ac-f-from","ac-f-to"].forEach(function(id){ var e=el(id); if(e) e.value=""; });
      ["ac-f-block","ac-f-q"].forEach(function(id){ var e=el(id); if(e) e.value=""; });
      renderAsgList();
    };
    el("b-acdraft").onclick=function(){ doSubmit(0); };
    el("b-acsubmit").onclick=function(){ doSubmit(1); };
    initSubModal();
    wireAddModal();
    wireRelModal();
    initCloseModal();
    loadAssignments();
  }
  function loadAssignments(){
    call({action:"act_assigned"}).then(function(d){
      ST.asgList = d.assignments||[];
      // keep the hidden select in sync as the canonical value holder (existing call sites read/set it)
      var sel=el("ac-asg");
      if(sel){
        sel.innerHTML='<option value="">— select assigned work —</option>';
        ST.asgList.forEach(function(a){
          var o=document.createElement("option"); o.value=a.name; o.textContent=a.name; sel.appendChild(o);
        });
      }
      buildAsgFilters();
      renderAsgList();
    });
  }
  function pctBand(a){
    var t=a.target_qty||0; if(t<=0) return "notgt";
    var p=a.pct||0;
    if(p<=0) return "b0";
    if(p<50) return "b1";
    if(p<100) return "b2";
    return "b3";
  }
  function buildAsgFilters(){
    // farm + task option sets derived from the data
    var farms={}, tasks={};
    (ST.asgList||[]).forEach(function(a){
      if(a.farm) farms[a.farm]=1;
      if(a.task) tasks[a.task]=1;
    });
    var fsel=el("ac-f-farm");
    if(fsel){
      var fkeep=fsel.value;
      fsel.innerHTML='<option value="">All '+esc(TX("top_plural","Farms")).toLowerCase()+'</option>';
      Object.keys(farms).sort().forEach(function(f){ var o=document.createElement("option"); o.value=f; o.textContent=f; fsel.appendChild(o); });
      fsel.value=fkeep||"";
    }
    var tsel=el("ac-f-task");
    if(tsel){
      var tkeep=tsel.value;
      tsel.innerHTML='<option value="">All tasks</option>';
      Object.keys(tasks).sort(function(x,y){ return taskName(x).localeCompare(taskName(y)); })
        .forEach(function(t){ var o=document.createElement("option"); o.value=t; o.textContent=taskName(t); tsel.appendChild(o); });
      tsel.value=tkeep||"";
    }
  }
  function updatePickerRowLive(asgName, target, projected){
    if(!asgName) return;
    var bar=document.querySelector('[data-progbar="'+cssq(asgName)+'"]');
    var pend=document.querySelector('[data-progpend="'+cssq(asgName)+'"]');
    var txt=document.querySelector('[data-progtxt="'+cssq(asgName)+'"]');
    if(!bar && !txt) return;
    var uom=""; var conf=0; var savedPending=0;
    var list=ST.asgList||[];
    for(var i=0;i<list.length;i++){ if(list[i].name===asgName){ uom=list[i].uom||""; conf=list[i].fulfilled_qty||0; savedPending=list[i].pending_qty||0; break; } }
    if(!(target>0)){ return; }
    // projected = confirmed-elsewhere + what is being typed now (from refresh()).
    // confirmed solid stays at conf; overlay covers everything recorded incl. live typing.
    var pctConf=conf/target*100; if(pctConf>100) pctConf=100; if(pctConf<0) pctConf=0;
    var pctRec=projected/target*100; if(pctRec<0) pctRec=0;
    var shownRec=pctRec>100?100:pctRec;
    var pctPend=shownRec-pctConf; if(pctPend<0) pctPend=0;
    var rem=target-projected; if(rem<0) rem=0;
    var confCol = pctRec>=100?"#0a0a0a":"#3aa76d";
    if(bar){ bar.style.width=pctConf+"%"; bar.style.background=confCol; }
    if(pend){ pend.style.left=pctConf+"%"; pend.style.width=pctPend+"%"; }
    var livePending=projected-conf; if(livePending<0) livePending=0;
    if(txt){ txt.innerHTML=fmt(pctRec,0)+"% · "+fmt(rem)+" "+esc(uom)+" left"+(projected>target?" (over)":"")+(livePending>0?(' <span style="color:#3aa76d">('+fmt(livePending)+' pending)</span>'):''); txt.style.color = projected>target?"#a00":"#888"; }
  }
  function renderAsgList(){
    var box=el("ac-asg-list"); if(!box) return;
    var list=ST.asgList||[];
    var ffarm=(el("ac-f-farm")&&el("ac-f-farm").value)||"";
    var ftask=(el("ac-f-task")&&el("ac-f-task").value)||"";
    var fblock=((el("ac-f-block")&&el("ac-f-block").value)||"").trim().toLowerCase();
    var fband=(el("ac-f-pct")&&el("ac-f-pct").value)||"";
    var fq=((el("ac-f-q")&&el("ac-f-q").value)||"").trim().toLowerCase();
    var ffrom=(el("ac-f-from")&&el("ac-f-from").value)||"";
    var fto=(el("ac-f-to")&&el("ac-f-to").value)||"";
    var shown=0;
    var h="";
    list.forEach(function(a){
      if(ffarm && a.farm!==ffarm) return;
      if(ftask && a.task!==ftask) return;
      if(fblock && (lbl(a.block_section)||"").toLowerCase().indexOf(fblock)<0) return;
      if(fband && pctBand(a)!==fband) return;
      if(ffrom && a.to_date && a.to_date<ffrom) return;
      if(fto && a.from_date && a.from_date>fto) return;
      if(fq){
        var hay=((a.name||"")+" "+(a.farm||"")+" "+(a.block_section||"")+" "+taskName(a.task)).toLowerCase();
        if(hay.indexOf(fq)<0) return;
      }
      shown++;
      var t=a.target_qty||0;
      var pConf=Math.min(a.pct||0,100);
      var pRec=Math.min(a.pct_recorded||a.pct||0,100);
      var pPend=Math.max(0,pRec-pConf);
      var rem = a.remaining_qty<0?0:a.remaining_qty;
      var confCol = pConf>=100?"#0a0a0a":"#3aa76d";
      var prog = t>0
        ? ('<div style="height:5px;background:#eee;border:1px solid #ddd;margin-top:4px;overflow:hidden;position:relative">'
             +'<div data-progbar="'+esc(a.name)+'" style="position:absolute;left:0;top:0;height:100%;width:'+pConf+'%;background:'+confCol+'"></div>'
             +'<div data-progpend="'+esc(a.name)+'" style="position:absolute;left:'+pConf+'%;top:0;height:100%;width:'+pPend+'%;background:#9fdcbf"></div>'
           +'</div>'
           +'<div data-progtxt="'+esc(a.name)+'" style="font-size:9px;color:#888;margin-top:2px">'+fmt(pRec,0)+'% · '+fmt(rem)+' '+esc(a.uom||"")+' left'+(a.pending_qty>0?(' <span style="color:#3aa76d">('+fmt(a.pending_qty)+' pending)</span>'):'')+'</div>')
        : '<div style="font-size:9px;color:#a00;margin-top:3px">no target set</div>';
      var review = (a.in_review>0)?('<span class="asg-rv">'+a.in_review+' in review</span>'):"";
      var sel = (ST.asg===a.name) ? " sel" : "";
      h+='<div class="asg-row'+sel+'" data-asg="'+esc(a.name)+'">'+
           '<div class="asg-main"><span class="asg-farm">'+esc(a.farm)+'</span> · '+esc(blocksLbl(a))+
           '<div class="asg-task">'+esc(taskName(a.task))+review+'</div>'+prog+'</div>'+
           '<div class="asg-ref">'+esc(a.name)+'</div></div>';
    });
    if(!shown){ h='<div class="empty" style="margin:0">No assignments match these filters.</div>'; }
    box.innerHTML=h;
    var cnt=el("ac-asg-count"); if(cnt) cnt.textContent=shown+" of "+list.length;
    box.querySelectorAll(".asg-row").forEach(function(row){
      row.onclick=function(){
        var name=row.getAttribute("data-asg");
        if(ST._dirty && name!==ST.asg && !window.confirm("The quantities you typed are not saved. Leave them?")) return;
        var sel=el("ac-asg"); if(sel) sel.value=name;
        onAsg(name);
        // reflect selection highlight
        box.querySelectorAll(".asg-row").forEach(function(r){ r.classList.remove("sel"); });
        row.classList.add("sel");
      };
    });
  }

  function onAsg(explicitAsg){
    // Accept an explicit assignment (from resume/edit) OR read from the select/`this`.
    // A resumed draft may belong to a plan that's filtered out of the picker options,
    // so we must NOT rely on the select holding a matching option.
    var val = (typeof explicitAsg === "string" && explicitAsg)
      ? explicitAsg
      : ((this && this.value) ? this.value : "");
    // an approver's edit belongs to the record it was opened from: picking another
    // assignment ends it, or the next save would go to the wrong record
    if(val!==ST.asg && ST._editingDoc){ ST._editingDoc=null; ST._editingStage=null; var eb=el("ac-editbanner"); if(eb) eb.style.display="none"; }
    ST.asg=val; ST.cells={}; ST.hours={}; ST.confirm={}; ST.detail=null; ST._dirty=false;
    var asked=(ST._asgSeq=(ST._asgSeq||0)+1);
    el("ac-grid").innerHTML='<div class="empty">Loading…</div>';
    if(!ST.asg){ el("ac-detail").style.display="none"; refresh(); return; }
    return call({action:"act_detail",assignment:ST.asg}).then(function(d){
      if(asked!==ST._asgSeq) return;   // another assignment was picked while this one loaded
      var a=d.detail||{}; ST.detail=a;
      // if a live (in-review/confirmed) doc blocks entry, warn and lock
      renderDetail(a);
      // seed cells from any existing draft
      ST.cells = a.cells || {};
      ST.hours = a.cell_hours || {};
      renderGrid(a);
      refresh();
    }).catch(function(e){
      if(asked!==ST._asgSeq) return;
      el("ac-grid").innerHTML='<div class="empty">Could not load: '+esc(e&&e.message||e)+'</div>';
    });
  }

  function openActualForEdit(assignment, docname, stage){
    // Approver edits the entry grid for a pending doc, then approves from the tab.
    showTab("enter");
    var sel=el("ac-asg");
    if(sel){ sel.value=assignment; }
    ST.asg=assignment; ST.cells={}; ST.hours={}; ST.confirm={}; ST.detail=null;
    ST._editingDoc=docname; ST._editingStage=stage; ST._dirty=false;
    var asked=(ST._asgSeq=(ST._asgSeq||0)+1);
    el("ac-grid").innerHTML='<div class="empty">Loading…</div>';
    // edit_doc: the server seeds the grid from this pending record and leaves it unlocked
    call({action:"act_detail",assignment:assignment,edit_doc:docname}).then(function(d){
      if(asked!==ST._asgSeq) return;
      var a=d.detail||{}; ST.detail=a;
      renderDetail(a);
      ST.cells = a.cells || {};
      ST.hours = a.cell_hours || {};
      renderGrid(a);
      refresh();
      var banner=el("ac-editbanner");
      if(banner){
        banner.style.display="block";
        banner.innerHTML="Editing <b>"+esc(docname)+"</b> ("+esc(stage)+"). Adjust quantities and <b>Save Draft</b> to update, then approve it from the Approvals tab.";
      }
      toast("Loaded "+docname+" for editing");
    }).catch(function(e){ toast("Could not load for edit"); });
  }
  function renderDetail(a){
    var uom=a.uom||"";
    var over=a.over_target?true:false;
    var barPct=Math.min(a.pct||0,100);
    var barCol=over?"#0a0a0a":((a.pct||0)>=100?"#0a0a0a":"#3aa76d");
    // A record in review or confirmed locks entry. Its work is shown in the grid
    // below, so the note says so: a locked grid of zeros read as "nothing entered".
    var liveConf = a.live_state==="CONFIRMED";
    var liveWarn = a.live_name ? ('<div style="margin-top:8px;font-size:11px;color:'+(liveConf?'#0a5c33;border:1px solid #b5dcc5;background:#f2faf5':'#a06000;border:1px solid #ecd3a4;background:#fffaf0')+';padding:8px">'+
      (liveConf
        ? 'Actuals <b>'+esc(a.live_name)+'</b> are <b>confirmed</b>. The grid below shows the work recorded on it, read-only.'+
          (a.remaining_qty>0?' To finish the '+fmt(a.remaining_qty)+' '+esc(uom)+' left, the plan has to be closed or reopened.':'')
        : 'Actuals <b>'+esc(a.live_name)+'</b> are waiting for approval ('+esc(a.live_state)+'). The grid below shows what was entered, read-only. Wait for it to be confirmed or rejected before entering more.')+
      '</div>') : "";
    var draftNote = a.draft_name ? ('<div style="margin-top:8px;font-size:11px;color:#555">Resuming draft <b>'+esc(a.draft_name)+'</b> — edit and re-save.</div>') : "";
    el("ac-detail").style.display="block";
    el("ac-detail").innerHTML=
      '<div class="dl"><span class="k">'+esc(TX("top_singular","Farm"))+'</span><span class="v">'+esc(a.farm)+'</span></div>'+
      '<div class="dl"><span class="k">'+esc(TX("unit_singular","Block"))+'</span><span class="v">'+esc(blocksLbl(a))+'</span></div>'+
      '<div class="dl"><span class="k">Task</span><span class="v">'+esc(taskName(a.task))+'</span></div>'+
      '<div class="dl"><span class="k">Standard</span><span class="v">'+(a.daily_target>0?(fmt(a.daily_target)+" "+esc(uom||"unit")+"/day"):(a.task_kpi?esc(a.task_kpi):"—"))+'</span></div>'+
      '<div class="dl"><span class="k">'+esc(TX("unit_singular","Block"))+' Area</span><span class="v">'+(a.block_area>0?(fmt(a.block_area,2)+" Ha"):"—")+'</span></div>'+
      '<div class="dl"><span class="k">Rate</span><span class="v">KES '+fmt(a.rate,2)+' / '+esc(uom||"unit")+'</span></div>'+
      '<div class="dl"><span class="k">Period</span><span class="v">'+esc(a.from_date)+' → '+esc(a.to_date)+'</span></div>'+
      '<div class="dl"><span class="k">Target</span><span class="v big">'+fmt(a.target_qty)+' '+esc(uom)+'</span></div>'+
      '<div class="dl"><span class="k">Done so far</span><span class="v big">'+fmt(a.fulfilled_qty)+' '+esc(uom)+'</span></div>'+
      '<div class="dl"><span class="k">Remaining</span><span class="v big">'+(a.remaining_qty<0?"0":fmt(a.remaining_qty))+' '+esc(uom)+(over?' <span style="font-size:9px;font-weight:700;text-transform:uppercase;background:#0a0a0a;color:#fff;padding:1px 5px;border-radius:2px;margin-left:4px">over</span>':'')+'</span></div>'+
      '<div style="height:10px;background:#eee;border:1px solid #cfcfcf;margin-top:8px;overflow:hidden"><div style="height:100%;width:'+barPct+'%;background:'+barCol+'"></div></div>'+
      '<div style="font-size:10px;color:#777;margin-top:4px;text-align:right">'+fmt(a.pct,0)+'% fulfilled</div>'+
      draftNote + liveWarn +
      '<div id="ac-closebox" style="margin-top:14px"></div>'+
      '<div id="ac-cal" style="margin-top:14px"></div>';
    renderCalendar(a);
    loadCloseControl(a);
  }

  // ---- early close (both doc + plan; the farm manager or GM closes at once, others request) ----
  function loadCloseControl(a){
    var box=el("ac-closebox"); if(!box) return;
    box.innerHTML="";
    if(!ST.asg) return;
    call({action:"act_close_roles", assignment:ST.asg}).then(function(d){
      var state=(d.close_state||"");
      var tgt=d.target_qty||0, done=d.fulfilled_qty||0;
      var pctTxt = tgt>0 ? (fmt(done)+" of "+fmt(tgt)+" done") : (fmt(done)+" done");
      if(state==="Closed"){
        box.innerHTML='<div style="border:1px solid #0a0a0a;background:#0a0a0a;color:#fff;padding:10px 12px;font-size:11px">'+
          '<b>Plan closed early.</b> '+esc(pctTxt)+'. '+(d.close_reason?('Reason: '+esc(d.close_reason)):'')+
          (d.closed_by?('<div style="opacity:.75;margin-top:3px">Closed by '+esc(d.closed_by)+'</div>'):'')+'</div>';
        return;
      }
      var head='<div style="font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:#777;font-weight:700;margin-bottom:6px">Close this plan early</div>';
      if(state==="Pending Farm Manager"){
        // a section head's request: the farm manager rates it, and approving closes the plan
        var pfm='<div style="border:1px solid #a06000;background:#fff8ef;padding:10px 12px;font-size:11px;color:#7a4a00">'+
          '<b>Close requested — awaiting the farm manager.</b> '+esc(pctTxt)+'.'+
          (d.close_reason?('<div style="margin-top:3px">Reason: '+esc(d.close_reason)+'</div>'):'')+
          (d.close_requested_by?('<div style="opacity:.8;margin-top:2px">Requested by '+esc(d.close_requested_by)+'</div>'):'')+'</div>';
        if(d.can_fm_approve){
          pfm+='<button type="button" class="btn solid" id="ac-close-fmok" style="margin-top:10px">Rate &amp; close</button>';
        }
        box.innerHTML=head+pfm;
        var fbtn=el("ac-close-fmok");
        if(fbtn) fbtn.onclick=function(){ openCloseModal(true, d.close_reason||"", true); };
        return;
      }
      if(state==="Close Requested"){
        var pend='<div style="border:1px solid #a06000;background:#fff8ef;padding:10px 12px;font-size:11px;color:#7a4a00">'+
          '<b>Close requested — awaiting GM.</b> '+esc(pctTxt)+'.'+
          (d.close_reason?('<div style="margin-top:3px">Reason: '+esc(d.close_reason)+'</div>'):'')+
          (d.close_requested_by?('<div style="opacity:.8;margin-top:2px">Requested by '+esc(d.close_requested_by)+'</div>'):'')+'</div>';
        // an old request to the GM: the farm's farm manager (or the GM) answers it here
        if(d.can_close_now){
          pend+='<button type="button" class="btn solid" id="ac-close-confirm" style="margin-top:10px">Approve &amp; close now</button>';
        }
        box.innerHTML=head+pend;
        var cbtn=el("ac-close-confirm");
        if(cbtn) cbtn.onclick=function(){ openCloseModal(true, d.close_reason||""); };
        return;
      }
      // no close state yet: GM -> instant; FM/section head -> request
      var lr=d.last_close_rejection;
      if(lr){
        head+='<div style="border:1px solid #b91c1c;background:#fef2f2;color:#7f1d1d;padding:8px 12px;font-size:11px;margin-bottom:8px">'+
          '<b>Last close request was rejected</b> on '+esc(lr.on)+'.<div style="margin-top:3px">'+esc(lr.text)+'</div></div>';
      }
      if(d.can_close_now){
        // the plan's farm manager (or the GM, as backup) closes at once with a rating (2026-12-07)
        box.innerHTML=head+'<div style="font-size:11px;color:#555;margin-bottom:8px">'+esc(pctTxt)+'. You can close this plan immediately: rate the work done, any open draft is sent for approval and the remaining target is capped.</div>'+
          '<button type="button" class="btn solid" id="ac-close-now">Close plan now</button>';
        el("ac-close-now").onclick=function(){ openCloseModal(true, ""); };
      } else if(d.can_request){
        box.innerHTML=head+'<div style="font-size:11px;color:#555;margin-bottom:8px">'+esc(pctTxt)+'. '+
          'Send a close request to the farm manager — they rate the work, and their approval closes the plan. Entry stays open until then.</div>'+
          '<button type="button" class="btn" id="ac-close-req">Request close</button>';
        el("ac-close-req").onclick=function(){ openCloseModal(false, "", false, true); };
      } else {
        box.innerHTML="";  // no permission -> no control
      }
    }).catch(function(e){ box.innerHTML=""; });
  }
  // isGm: close now (the GM, or a farm manager approving a section head's request: fmApprove);
  // toFm: a section head's request, which the farm manager rates -- no rating asked here
  function openCloseModal(isGm, presetReason, fmApprove, toFm){
    var m=el("ac-closemodal"); if(!m) return;
    ST._closeIsGm=isGm;
    ST._closeToFm=!isGm && !!toFm;
    ST._planAct=null;
    el("ac-close-title").textContent = fmApprove ? "Rate & close" : (isGm ? "Close plan now" : "Request close");
    el("ac-close-desc").textContent = fmApprove
      ? "A section head asked to close this plan. Rate the work done: approving sends open draft actuals for approval (HR and the GM still approve them), caps the plan (target kept) and frees the workers."
      : isGm
      ? "Rate the work done. Open draft actuals are sent for approval (your close is the farm manager step on your own farm; HR and the GM still approve) and the plan is capped (target kept for reporting). A reason is required."
      : ST._closeToFm
      ? "This sends a close request to the farm manager, who rates the work and closes the plan. Entry stays open until then. A reason is required."
      : "This sends a close request to the GM. Entry stays open until they confirm. A reason is required.";
    var ta=el("ac-close-reason"); ta.value=presetReason||"";
    closeRating(!ST._closeToFm, "");
    el("ac-close-go").textContent = fmApprove ? "Close plan" : (isGm ? "Close now" : "Send request");
    el("ac-close-go").disabled = !ta.value.trim();
    m.style.display="flex";
  }
  // The same reason box, for the GM's two answers from the Approvals queues:
  // turning a close request down, and reopening a plan closed early. Each posts
  // the plan and the reason, then reloads the queue it was opened from.
  // A RATING WITH EVERY EARLY CLOSE: asked of whoever requests it, and of the GM
  // when closing (prefilled with the request's). Added to the reason box here so
  // the page's HTML needs no change.
  function closeRating(show, preset){
    var w=el("ac-close-rating-wrap");
    if(!w){
      w=document.createElement("div"); w.id="ac-close-rating-wrap"; w.style.marginTop="10px";
      w.innerHTML='<label style="display:block;font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--mute);font-weight:600;margin-bottom:5px">Rating of the work done (required)</label>'+
        '<select id="ac-close-rating" style="font-family:inherit;font-size:13px;border:1px solid var(--line);padding:7px 10px;border-radius:8px;background:#fff">'+
        '<option value="">— rate it —</option><option>1 - Good</option><option>2 - Fair</option><option>3 - Rework</option></select>';
      var ta=el("ac-close-reason"); ta.parentNode.insertBefore(w, ta.nextSibling);
    }
    w.style.display=show?"block":"none";
    el("ac-close-rating").value=preset||"";
  }
  var PLAN_ACTS = {
    approve: {action:"act_close_confirm", title:"Approve close & rate", go:"Close plan",
      desc:"Confirms open actuals, caps the plan (target kept) and frees the workers. Rate the work done: the request's rating is filled in, change it if you see it differently.",
      done:"Plan closed", reload:function(){ loadCloseRequests(); }},
    reject: {action:"act_close_reject", title:"Reject close request", go:"Reject request",
      desc:"The plan stays open and entry carries on. Whoever asked sees that it was rejected, and your reason.",
      done:"Close request rejected", reload:function(){ loadCloseRequests(); }},
    reopen: {action:"act_reopen", title:"Reopen plan", go:"Reopen plan",
      desc:"The plan opens for entry again. Actuals the close sent for approval stay in the approval chain, and released workers stay released — re-add anyone still needed with Add crew.",
      done:"Plan reopened", reload:function(){ loadClosedPlans(); }}
  };
  function openPlanModal(kind, plan, presetReason, presetRating){
    var m=el("ac-closemodal"); if(!m) return;
    var pa=PLAN_ACTS[kind];
    ST._planAct={kind:kind, plan:plan};
    el("ac-close-title").textContent = pa.title+" · "+plan;
    el("ac-close-desc").textContent = pa.desc;
    var ta=el("ac-close-reason"); ta.value=presetReason||"";
    closeRating(kind==="approve", presetRating);
    el("ac-close-go").textContent = pa.go;
    el("ac-close-go").disabled = !ta.value.trim();
    m.style.display="flex";
  }
  function submitPlanAct(reason){
    var pa=PLAN_ACTS[ST._planAct.kind], plan=ST._planAct.plan;
    var args={action:pa.action, plan:plan, reason:reason};
    if(ST._planAct.kind==="approve"){
      args.rating=el("ac-close-rating").value;
      if(!args.rating){ toast("Rate the work done first"); return; }
    }
    el("ac-close-go").disabled=true;
    call(args).then(function(d){
      if(d.error){ toast("Error: "+d.error); el("ac-close-go").disabled=false; return; }
      closeCloseModal();
      toast(pa.done+" · "+plan);
      pa.reload();
    }).catch(function(e){ toast("Failed"); el("ac-close-go").disabled=false; });
  }
  function closeCloseModal(){ var m=el("ac-closemodal"); if(m) m.style.display="none"; }
  function submitClose(){
    var reason=(el("ac-close-reason").value||"").trim();
    if(!reason){ toast("A reason is required"); return; }
    if(ST._planAct){ submitPlanAct(reason); return; }
    var act = ST._closeIsGm ? "act_close_confirm" : "act_close_request";
    var rating=(el("ac-close-rating") && !ST._closeToFm) ? el("ac-close-rating").value : "";
    if(!rating && !ST._closeToFm){ toast("Rate the work done first"); return; }
    el("ac-close-go").disabled=true;
    call({action:act, assignment:ST.asg, reason:reason, rating:rating}).then(function(d){
      if(d.error){ toast("Error: "+d.error); el("ac-close-go").disabled=false; return; }
      closeCloseModal();
      if(ST._closeIsGm && (d.skipped_duplicates||[]).length){
        window.alert("The plan is closed, but "+d.skipped_duplicates.length+" record"+(d.skipped_duplicates.length>1?"s were":" was")+
          " left out because a worker already has work on the same day, or it was not ticked:\n\n• "+d.skipped_duplicates.join("\n• ")+
          "\n\nOpen each one, correct it and submit it. It is not paid until then.");
      }
      if(ST._closeIsGm){
        toast("Plan closed — "+fmt(d.finalised_actuals||0)+" actuals sent on for approval"+(d.fm_step_taken?" ("+fmt(d.fm_step_taken)+" approved by you as farm manager)":"")+" · "+fmt(d.fulfilled_qty)+"/"+fmt(d.target_qty)+" done");
      } else {
        toast("Close request sent to the "+(d.sent_to==="Farm Manager"?"farm manager":"GM"));
      }
      // reload detail so the close box + grid reflect new state
      onAsg(ST.asg);
    }).catch(function(e){ toast("Close failed"); el("ac-close-go").disabled=false; });
  }
  function initCloseModal(){
    var x=el("ac-close-x"); if(x) x.onclick=closeCloseModal;
    var c=el("ac-close-cancel"); if(c) c.onclick=closeCloseModal;
    var g=el("ac-close-go"); if(g) g.onclick=submitClose;
    var ta=el("ac-close-reason"); if(ta) ta.oninput=function(){ el("ac-close-go").disabled=!ta.value.trim(); };
    var ov=el("ac-closemodal"); if(ov) ov.onclick=function(ev){ if(ev.target===ov) closeCloseModal(); };
  }

  function ck(emp,date){ return emp+"~"+date; }

  function renderGrid(a){
    var box=el("ac-grid");
    var workers=a.workers||[];
    var days=daysBetween(a.from_date,a.to_date);
    if(!workers.length){ box.innerHTML='<div class="empty">No workers on this assignment.</div>'; return; }
    // all workers released? (plan closed early -> everyone marked Left)
    var anyActive=false;
    for(var wi=0; wi<workers.length; wi++){ if((workers[wi].status||"Active")!=="Left"){ anyActive=true; break; } }
    // a record sent back, or left out of an early close, is still finished here: every
    // released worker keeps the days up to the day they left
    if(!anyActive && !a.draft_name && !a.live_name && !ST._editingDoc){
      var closedNote = a.close_state==="Closed" ? "This plan was closed early." : "All workers on this assignment have been released.";
      box.innerHTML='<div class="empty" style="line-height:1.6">'+
        '<b>'+esc(closedNote)+'</b><br>'+
        'All '+fmt(workers.length)+' worker'+(workers.length>1?"s":"")+' were released (marked left), so there is nothing to enter here.<br>'+
        '<span style="font-size:11px;color:#999">Their recorded work and pay are unchanged — view them in the plan’s lineage on the dashboard.</span>'+
        '</div>';
      return;
    }
    if(!days.length){ box.innerHTML='<div class="empty">This plan has no date range.</div>'; return; }
    var locked = a.live_name ? true : false;

    var h='<div style="display:flex;gap:14px;flex-wrap:wrap;font-size:10px;color:#777;margin-bottom:6px">'+
          '<span><b style="color:#bbb">·</b> rest day / holiday &mdash; <b>ask</b> to record work on it</span>'+
          '<span><b style="color:#a06000">asked</b> off-day request waiting for the Farm Manager</span>'+
          '<span><b style="color:#0a7a43">off ✓</b> off day approved for work</span>'+
          '<span><b style="color:#c2760c">L</b> approved leave (blocked)</span>'+
          '<span><b style="color:#d97706">○</b> pending leave (can still enter)</span>'+
          '<span><b style="color:#0a7a43">in 06:52</b> time scanned in (P = marked present, no scan time)</span>'+
          '<span><b style="color:#b91c1c">A</b> marked Absent — if they were at work, enter the quantity and tick them present on saving (HR gets an attendance correction)</span>'+
          '<span><b style="color:#a06000">?</b> no record either way — presence unknown; on saving you confirm who was at work</span>'+
          '<span><b style="color:#7c3aed">✓ conf</b> no scan yet, confirmed present by hand (HR checks it)</span>'+
          (a.hourly?hourlyWeekendHint(a):'')+
          '</div>'+
          '<div style="overflow-x:auto"><table class="grid"><thead><tr>'+
          '<th class="wname">Worker</th>';
    days.forEach(function(iso){
      h+='<th class="dcol"><div class="dow">'+dowShort(iso)+'</div><div class="dnum">'+dnum(iso)+'</div><div class="dmon">'+monLabel(iso)+'</div></th>';
    });
    h+='<th class="trow">Total</th></tr></thead><tbody>';
    workers.forEach(function(w){
      var perm=!isTaskWorker(w);
      var isLeft=(w.status||"Active")==="Left";
      var alabel=workerActiveLabel(w);
      var rowcls=(perm?"perm ":"")+(isLeft?"leftrow":"");
      // substitute affordance: only Active Task Workers on an unlocked grid are swappable
      var canSub = !perm && !isLeft && !locked;
      var subBtn = canSub ? ('<button type="button" class="subbtn" title="Substitute this worker" data-sub-emp="'+esc(w.employee)+'" data-sub-name="'+esc(w.employee_name||w.employee)+'">swap</button>') : '';
      // RELEASE, beside swap. Swap needs somebody to take their place; this says
      // they have moved on and nobody is replacing them. Everything they have
      // recorded here stays, and they become free for another task.
      var relBtn = canSub ? ('<button type="button" class="relbtn" title="Release this worker from this assignment. What they have recorded here is kept, and they become free for another task." data-rel-emp="'+esc(w.employee)+'" data-rel-name="'+esc(w.employee_name||w.employee)+'">release</button>') : '';
      h+='<tr class="'+rowcls.trim()+'"><td class="wname"><span class="nm">'+esc(w.employee_name||w.employee)+'</span>'+(perm?'<span class="mini">salaried</span>':'')+(isLeft?'<span class="mini left">left</span>':'')+(w.start_date&&!isLeft?'<span class="mini repl">replacement</span>':'')+subBtn+relBtn+(alabel?'<div style="font-size:8px;color:#999;margin-top:1px">'+esc(alabel)+'</div>':'')+'</td>';
      days.forEach(function(iso){
        var active=cellActive(w,iso);
        var isOff=offDay(w,iso);
        var isLeave=leaveDay(w,iso);
        var isLeavePend=leavePendingDay(w,iso);
        var val=(locked?(a.live_cells||{}):ST.cells)[ck(w.employee,iso)];
        var cellLocked = locked || !active;
        if(!active){
          if(isLeave){
            h+='<td class="dcell leaveday" title="approved leave">L</td>';
          } else if(isOff){
            var odr=odReq(w,iso);
            if(odr && odr.status==="Pending"){
              h+='<td class="dcell offday odpend" title="Asked by '+esc(odr.requested_by||"")+': '+esc(odr.reason||"")+' — waiting for the Farm Manager">asked</td>';
            } else {
              var rej=(odr && odr.status==="Rejected");
              var tip=rej ? ('Rejected by '+esc(odr.decided_by||"")+': '+esc(odr.note||"")+' — ask again if it is still needed') : 'rest day / holiday — ask the Farm Manager to let you record work on it';
              h+='<td class="dcell offday'+(rej?' odrej':'')+'" title="'+tip+'">'+(rej?'✕':'·')+
                 ((locked||isLeft||!(ST.roles&&ST.roles.off_day_requests))?'':'<button type="button" class="odask" data-od-emp="'+esc(w.employee)+'" data-od-name="'+esc(w.employee_name||w.employee)+'" data-od-date="'+iso+'">'+(rej?'ask again':'ask')+'</button>')+'</td>';
            }
          } else {
            h+='<td class="dcell closed" title="not active this day"></td>';
          }
        } else {
          var pendCls = isLeavePend ? " leavepend" : "";
          var odOpen = isOff && odApproved(w,iso);
          if(odOpen) pendCls += " odok";
          var pendTitle = isLeavePend ? ' title="pending leave request — not yet approved"' : '';
          // presence strip: time in (scan) / P (manual present) / A (absent) / ? (no record)
          var pmark="";
          if(a.today && iso<=a.today){
            var scanT=(w.scan_dates||{})[iso];
            var attP=(w.present_dates||{})[iso];
            var attA=(w.absent_dates||{})[iso];
            var pbase='display:block;text-align:center;font-size:8.5px;font-weight:700;line-height:1.2;margin-top:1px;';
            if(scanT){
              pmark='<span title="scanned in at '+esc(scanT)+'" style="'+pbase+'color:#0a7a43">in '+esc(scanT)+'</span>';
            } else if(attP){
              pmark='<span title="attendance marked Present (no scan time)" style="'+pbase+'color:#0a7a43">P</span>';
            } else if(attA && (a.cell_confirmed||{})[ck(w.employee,iso)]){
              pmark='<span title="marked Absent; confirmed present by '+esc(a.cell_confirmed[ck(w.employee,iso)])+' — attendance correction sent to HR" style="'+pbase+'color:#7c3aed">A ✓ conf</span>';
            } else if(attA){
              pmark='<span title="marked Absent this day (submitted attendance)" style="'+pbase+'color:#b91c1c">A · absent</span>';
            } else if((a.cell_confirmed||{})[ck(w.employee,iso)]){
              pmark='<span title="no scan yet; confirmed present by '+esc(a.cell_confirmed[ck(w.employee,iso)])+' (HR checks it in the payroll check)" style="'+pbase+'color:#7c3aed">✓ conf</span>';
            } else {
              pmark='<span title="no scan and no attendance record — presence unknown" style="'+pbase+'color:#a06000">?</span>';
            }
          }
          // The hours box appears only where a day can be split. With the
          // switch off this cell is exactly what it has always been.
          var hrsBox='';
          if(a.allow_split_day){
            var hv=ST.hours[ck(w.employee,iso)];
            if(hv==null||hv==="") hv=stdHours(iso, a.standard_day);
            hrsBox='<input type="number" min="0" step="any" class="hcell" '+(cellLocked?"disabled":"")+
              ' data-hemp="'+esc(w.employee)+'" data-hdate="'+iso+'" value="'+esc(hv)+
              '" title="Hours this task took on '+iso+'. Pre-filled with the standard day; '+
              'change it only if the day was shared with another task.">';
          }
          h+='<td class="dcell'+pendCls+'"'+pendTitle+' style="position:relative"><input type="number" min="0" step="any" '+(cellLocked?"disabled":"")+' data-emp="'+esc(w.employee)+'" data-date="'+iso+'" data-et="'+esc(w.employment_type||"")+'" value="'+(val!=null&&val!==""?esc(val):"")+'" placeholder="0">'+hrsBox+(isLeavePend?'<span class="lp-dot" title="pending leave">○</span>':'')+(odOpen?'<span class="od-ok" title="off day — approved by '+esc(odReq(w,iso).decided_by||"")+'">off ✓</span>':'')+pmark+'</td>';
        }
      });
      h+='<td class="trow" data-wtot="'+esc(w.employee)+'">0</td></tr>';
    });
    h+='</tbody><tfoot><tr><td class="wname">Day total</td>';
    days.forEach(function(iso){ h+='<td class="dtot" data-dtot="'+iso+'">0</td>'; });
    h+='<td class="trow" data-grand>0</td></tr></tfoot></table></div>';
    box.innerHTML=h;

    // ADD A WORKER. The grid offers only this assignment's roster, so somebody
    // who worked and is not on it cannot be recorded at all -- which is the gap
    // this closes. Gated to FM / HR head / GM, and the server enforces the same
    // rule; shown-but-disabled for everyone else, because a control that simply
    // is not there teaches nobody who to ask.
    var mayAdd = ST.roles && (ST.roles.is_farm_manager || ST.roles.is_hr_head || ST.roles.is_gm);
    var addbar = document.createElement("div");
    addbar.className = "ac-addbar";
    addbar.innerHTML = locked
      ? '<span class="ac-addnote">This entry is locked, so the crew cannot change.</span>'
      : (mayAdd
        ? '<button type="button" class="btn" id="ac-addcrew">+ Add a worker</button>'+
          '<span class="ac-addnote">For somebody who worked and is not listed. Nobody has to leave to make room.</span>'
        : '<button type="button" class="btn" disabled>+ Add a worker</button>'+
          '<span class="ac-addnote">Only a Farm Manager, the HR head or the GM can change the crew.</span>');
    box.appendChild(addbar);
    var addCrewBtn = el("ac-addcrew");
    if(addCrewBtn){ addCrewBtn.onclick=function(){ openAddModal(a); }; }

    box.querySelectorAll("input[data-emp]").forEach(function(inp){
      inp.oninput=function(){
        var key=ck(inp.getAttribute("data-emp"), inp.getAttribute("data-date"));
        var v=parseFloat(inp.value);
        if(isNaN(v)||v<=0){ delete ST.cells[key]; } else { ST.cells[key]=v; }
        ST._dirty=true;
        recompute(a);
      };
    });
    box.querySelectorAll("[data-od-emp]").forEach(function(btn){
      btn.onclick=function(ev){
        ev.stopPropagation();
        var emp=btn.getAttribute("data-od-emp"), nm=btn.getAttribute("data-od-name"), dt=btn.getAttribute("data-od-date");
        askReason(nm+" is off on "+dt, "Why were they called in? The approver decides before the day can be recorded.", "Send request", function(why, done){
          call({action:"od_request", assignment:ST.asg, employee:emp, work_date:dt, reason:why}).then(function(d){
            if(d.error){ done(d.error); return; }
            done(); onAsg(ST.asg);
          }).catch(function(e){ done("Could not send: "+e.message); });
        });
      };
    });
    box.querySelectorAll("[data-rel-emp]").forEach(function(btn){
      btn.onclick=function(ev){
        ev.stopPropagation();
        var emp=btn.getAttribute("data-rel-emp");
        var who=btn.getAttribute("data-rel-name")||emp;
        openRelModal(a, emp, who);
      };
    });
    box.querySelectorAll("input[data-hemp]").forEach(function(inp){
      inp.oninput=function(){
        var key=ck(inp.getAttribute("data-hemp"), inp.getAttribute("data-hdate"));
        var v=parseFloat(inp.value);
        // an emptied box is not zero hours, it is "use the standard" -- which is
        // what the server does with an absent value too
        if(isNaN(v)||v<=0){ delete ST.hours[key]; } else { ST.hours[key]=v; }
      };
    });
    // wire substitute buttons
    box.querySelectorAll("[data-sub-emp]").forEach(function(btn){
      btn.onclick=function(ev){
        ev.stopPropagation();
        openSubModal(btn.getAttribute("data-sub-emp"), btn.getAttribute("data-sub-name"));
      };
    });
    recompute(a);
  }

  function recompute(a){
    var rate=a.rate||0;
    var workers=a.workers||[];
    var days=daysBetween(a.from_date,a.to_date);
    var grand=0, grandPay=0, payPeople={}, people={};
    var twNow=0, salNow=0;
    // a locked grid totals the record that locks it; an open one totals the entry
    var srcCells = a.live_name ? (a.live_cells||{}) : ST.cells;
    // per-worker + per-day totals
    var wtot={}, dtot={};
    workers.forEach(function(w){ wtot[w.employee]=0; });
    days.forEach(function(iso){ dtot[iso]=0; });
    workers.forEach(function(w){
      var isTW=isTaskWorker(w);
      days.forEach(function(iso){
        if(!cellActive(w,iso)) return;   // skip cells outside this worker's active window
        var q=srcCells[ck(w.employee,iso)]||0;
        if(!a.live_name) q=paidQty(a, iso, q);   // a saved record already holds the paid hours
        if(q>0){
          wtot[w.employee]+=q; dtot[iso]+=q; grand+=q;
          people[w.employee]=1;
          if(isTW){ grandPay+=q*rate; payPeople[w.employee]=1; twNow+=q; }
          else { salNow+=q; }
        }
      });
    });
    // write cells
    var box=el("ac-grid");
    workers.forEach(function(w){
      var c=box.querySelector('[data-wtot="'+cssq(w.employee)+'"]');
      if(c){ var isTW=isTaskWorker(w); c.textContent=fmt(wtot[w.employee])+(isTW&&wtot[w.employee]>0?(" · "+fmt(wtot[w.employee]*rate)):""); }
    });
    days.forEach(function(iso){
      var c=box.querySelector('[data-dtot="'+iso+'"]');
      if(c) c.textContent=fmt(dtot[iso]);
    });
    var g=box.querySelector('[data-grand]'); if(g) g.textContent=fmt(grand);
    // KPIs
    el("o-people").textContent=Object.keys(people).length;
    el("o-paid").textContent=Object.keys(payPeople).length;
    el("o-pay").textContent = grandPay>0?fmt(grandPay,2):"—";
    // remaining preview: target - (already-confirmed-elsewhere + this draft)
    var target=a.target_qty||0;
    var alreadyDone=(a.done!=null?a.done:(a.fulfilled_qty||0));  // qty confirmed on OTHER docs for this plan
    // locked: grand is the locking record's own total, which `done` leaves out
    var projected=alreadyDone+grand;
    var projRemain=target-projected;
    var over=target>0 && projected>target;
    var noTarget=!(target>0);
    var salariedOnly = (twNow<=0) && (salNow>0);
    var balanceLine = "";
    if(target>0){
      balanceLine = ' · <span style="color:#555">task-worker <b>'+fmt(twNow)+'</b> + salaried <b>'+fmt(salNow)+'</b>'+
        ' · balance vs target <b>'+(projRemain<0?"0":fmt(projRemain))+' '+esc(a.uom||"")+'</b></span>';
    }
    if(a.live_name){
      el("ac-varnote").innerHTML="Recorded on <b>"+esc(a.live_name)+"</b> ("+esc(a.live_state)+"): <b>"+fmt(grand)+"</b> "+esc(a.uom||"")+
        " · task-worker <b>"+fmt(twNow)+"</b> + salaried <b>"+fmt(salNow)+"</b> · payment <b>KES "+fmt(grandPay,2)+"</b>";
    } else
    el("ac-varnote").innerHTML="This entry adds <b>"+fmt(grand)+"</b> "+esc(a.uom||"")+" · projected remaining <b>"+(projRemain<0?"0":fmt(projRemain))+"</b>"+(over?' <span style="color:#a00;font-weight:700">⚠ exceeds target — reduce by '+fmt(projected-target)+' to submit</span>':'')+(noTarget?' <span style="color:#a00;font-weight:700">⚠ plan has no target set — cannot submit</span>':'')+" · payment <b>KES "+fmt(grandPay,2)+"</b>"+balanceLine+(salariedOnly&&projRemain>0?' <span style="color:#0a7a43;font-weight:600">✓ salaried — balance documented, no need to finish target</span>':'');
    // LIVE picker row: reflect the qty being typed (not yet saved) on the selected assignment's bar + "left"
    updatePickerRowLive(ST.asg, target, projected);
    var locked=a.live_name?true:false;
    // "completed" = plan reaches 100% of target OR the crew is salaried-only (paid fixed, not qty x rate)
    var complete = (target>0 && Math.abs(projected-target) < 0.0001) || (salariedOnly && !noTarget)
      || (a.close_state==="Closed" && !over && !noTarget);   // closed below target on purpose
    // DRAFT: allowed whenever there is qty entered, target exists, not over, not locked
    var draftReady = ST.asg && grand>0 && !locked && !over && !noTarget;
    // SUBMIT: when plan qty is completed (100%) OR salaried-only (documented balance)
    var submitReady = draftReady && complete;
    el("b-acdraft").disabled=!draftReady || !!ST._saving;
    el("b-acsubmit").disabled=!submitReady || !!ST._saving;
    ST._over=over; ST._noTarget=noTarget; ST._projRemain=projRemain; ST._complete=complete;
    // submit hint: show how much more is needed to complete before submit unlocks
    var hint=el("ac-submithint");
    if(hint){
      if(locked){ hint.innerHTML=""; }
      else if(noTarget){ hint.innerHTML=""; }
      else if(over){ hint.innerHTML=""; }
      else if(!complete){
        var need = target - projected;
        hint.innerHTML = '<span style="color:#a06000">Submit unlocks when the target is completed — '+fmt(projected)+' of '+fmt(target)+' '+esc(a.uom||"")+' done, enter <b>'+fmt(need)+'</b> more (you can Save Draft meanwhile).</span>';
      } else if(salariedOnly && projRemain>0){
        hint.innerHTML = '<span style="color:#0a7a43;font-weight:600">✓ Salaried crew — ready to submit. Balance of '+fmt(projRemain)+' '+esc(a.uom||"")+' will be documented, not required.</span>';
      } else {
        hint.innerHTML = '<span style="color:#0a7a43;font-weight:600">✓ Target completed — ready to submit for approval.</span>';
      }
    }
  }
  function cssq(s){ return (s||"").replace(/"/g,'\\\"'); }

  function doSubmit(submitNow){
    var payload=[];
    for(var key in ST.cells){
      if(ST.cells[key]>0){
        // fourth field, optional: the server falls back to the standard day when
        // it is absent, so a cell nobody touched sends three as it always did
        var hv=ST.hours[key];
        payload.push(key+"~"+ST.cells[key]+(hv>0?("~"+hv):""));
      }
    }
    if(!payload.length){ toast("Enter at least one quantity"); return; }
    // ONE SAVE AT A TIME (2026-12-02): a second click while the first save was still
    // on its way made a second, identical draft (WMAC-1781403/-1781404, Endebess
    // security, 30 Nov), and then each draft blocked the other as "one worker, one
    // day, one task". The buttons stay off until the server has answered.
    if(ST._saving){ toast("Still saving — wait for it to finish"); return; }
    var args={ action:"act_submit", assignment:ST.asg, rows:payload.join("|") };
    if(ST.confirm && Object.keys(ST.confirm).length) args.confirm_present=Object.keys(ST.confirm).join("|");
    if(submitNow) args.submit_now=1;
    if(ST._editingDoc){ args.edit_doc=ST._editingDoc; }  // approver updating a pending doc in place
    el("b-acdraft").disabled=true; el("b-acsubmit").disabled=true;
    function sendSave(a2){
      if(ST._saving) return;
      ST._saving=true;
      call(a2).then(function(d){ ST._saving=false; handleResp(d); })
        .catch(function(e){ ST._saving=false; toast(e && e.message ? e.message : "Failed to save"); refresh(); });
    }
    function handleResp(d){
      if(d.needs_presence){
        // NO SCAN YET: the biometric data can come in late. Tick who was at work;
        // they are paid and HR checks them in the payroll check. The unticked
        // days are left out of this record.
        var pbox=el("ac-presence");
        if(!pbox){ pbox=document.createElement("div"); pbox.id="ac-presence";
          pbox.style.cssText="margin:10px 0;padding:10px 12px;border:1px solid #c4b5fd;background:#f5f3ff;border-radius:10px;font-size:12.5px";
          var phost=el("b-acsubmit").parentNode; phost.parentNode.insertBefore(pbox, phost); }
        var plist=d.presence||[];
        var nAbs=plist.filter(function(x){ return x.absent; }).length;
        pbox.innerHTML='<b>'+plist.length+' worker-day'+(plist.length>1?'s':'')+' with no proof of attendance'+(nAbs?' ('+nAbs+' marked Absent)':'')+'.</b> '+
          'Tick each person you know was at work: they are paid and HR checks them against the biometric later. '+
          (nAbs?'For a day marked <b>Absent</b>, ticking also sends HR an attendance correction to approve. ':'')+
          'Unticked days are left out of this record.'+
          '<div style="margin:6px 0"><label style="font-size:11.5px"><input type="checkbox" id="ac-pr-all"> tick all</label></div>'+
          '<div style="max-height:260px;overflow:auto;margin:4px 0 8px">'+plist.map(function(x,i){
            return '<label style="display:block;padding:2px 0"><input type="checkbox" data-pr="'+i+'"> '+esc(x.name)+' <span style="color:#777">('+esc(x.employee)+') — '+esc(x.date)+'</span>'+
              (x.absent?' <span style="color:#b91c1c;font-weight:700;font-size:11px">marked Absent</span>':' <span style="color:#a06000;font-size:11px">no scan yet</span>')+'</label>'; }).join("")+'</div>'+
          '<button class="btn good" id="ac-pr-go">Save: ticked were present</button> <button class="btn" id="ac-pr-no">Cancel</button>';
        el("ac-pr-all").onchange=function(){ var on=this.checked; pbox.querySelectorAll("input[data-pr]").forEach(function(c){ c.checked=on; }); };
        el("ac-pr-go").onclick=function(){
          ST.confirm=ST.confirm||{};
          var keep=0;
          pbox.querySelectorAll("input[data-pr]").forEach(function(c){
            var x=plist[+c.getAttribute("data-pr")], key=ck(x.employee,x.date);
            if(c.checked){ ST.confirm[key]=1; keep++; } else { delete ST.cells[key]; delete ST.hours[key]; }
          });
          pbox.remove();
          if(!keep && !Object.keys(ST.cells).length){ toast("Nothing left to save"); refresh(); onAsg(ST.asg); return; }
          doSubmit(submitNow);
        };
        el("ac-pr-no").onclick=function(){ pbox.remove(); refresh(); };
        el("b-acdraft").disabled=false; el("b-acsubmit").disabled=false;
        return;
      }
      if(d.needs_att_override){
        // TIME & ATTENDANCE gate: these worker-days clash with attendance/leave/offs
        var lines=(d.att_conflicts||[]).map(function(c){ return "• "+(c.name||c.employee)+": "+(c.reasons||[]).join("; "); });
        if(d.can_override===0){
          // absent-day entries are a Farm Manager decision — no override for this user
          window.alert("Attendance check — these entries include workers marked ABSENT:\n\n"+lines.join("\n")+"\n\n"+(d.override_blocked||"Only the Farm Manager (or GM) can approve recording actuals on an absent day."));
          refresh(); onAsg(ST.asg);
          return;
        }
        if(window.confirm("Attendance check — quantities entered for workers who were not supposed to be at work:\n\n"+lines.join("\n")+"\n\nRecord these actuals anyway? The override is recorded on the document.")){
          args.att_override=1;
          sendSave(args);
        } else { refresh(); onAsg(ST.asg); }
        return;
      }
      if(d.needs_qty_reason){
        // UNUSUALLY HIGH QUANTITIES: saved only with a reason, kept on each row and
        // raised again in the payroll check. Asked in the page, not a browser prompt.
        var qbox=el("ac-qtyreason");
        if(!qbox){ qbox=document.createElement("div"); qbox.id="ac-qtyreason";
          qbox.style.cssText="margin:10px 0;padding:10px 12px;border:1px solid #fde68a;background:#fffbeb;border-radius:10px;font-size:12.5px";
          var host=el("b-acsubmit").parentNode; host.parentNode.insertBefore(qbox, host); }
        qbox.innerHTML='<b>Unusually high quantities. Say why before saving:</b><ul style="margin:6px 0 8px 18px">'+
          (d.qty_flagged||[]).map(function(x){ return '<li>'+esc(x)+'</li>'; }).join("")+'</ul>'+
          '<input id="ac-qr-in" style="width:70%;padding:6px 9px;border:1px solid var(--line);border-radius:8px" placeholder="e.g. double shift agreed with the farm manager"> '+
          '<button class="btn" id="ac-qr-go">Save with this reason</button> <button class="btn" id="ac-qr-no">Fix the numbers instead</button>';
        el("ac-qr-go").onclick=function(){ var v=(el("ac-qr-in").value||"").trim(); if(!v){ toast("Write the reason first"); return; }
          args.qty_reason=v; qbox.remove(); sendSave(args); };
        el("ac-qr-no").onclick=function(){ qbox.remove(); refresh(); };
        el("b-acdraft").disabled=false; el("b-acsubmit").disabled=false;
        return;
      }
      if(d.att_overridden){ toast("Attendance override logged for "+d.att_overridden+" worker"+(d.att_overridden>1?"s":"")); }
      if(d.attendance_requests && d.attendance_requests.length){ toast("Sent HR "+d.attendance_requests.length+" attendance correction"+(d.attendance_requests.length>1?"s":"")+" for the ticked Absent days"); }
      if(d.error){ toast("Error: "+d.error); refresh(); return; }
      // Advisory, and deliberately so: the rows were written either way. Shown
      // as an alert rather than a toast because a toast is missed, and the whole
      // point of these two is that somebody reads them.
      var notes=[];
      if(d.released_warning) notes.push(d.released_warning);
      if(d.joined_warning) notes.push(d.joined_warning);
      if(notes.length) window.alert("Recorded, with a note:\n\n• "+notes.join("\n\n• "));
      if(d.submit_blocked){ toast(d.submit_blocked); }
      else if(ST._editingDoc){ toast("Updated "+d.name+" · "+fmt(d.total_actual_qty)+" "+(ST.detail&&ST.detail.uom?ST.detail.uom:"")); var bn=el("ac-editbanner"); if(bn){bn.style.display="none";} ST._editingDoc=null; ST._editingStage=null; }
      else toast((submitNow?"Submitted ":"Draft saved ")+d.name+" · "+fmt(d.total_actual_qty)+" "+(ST.detail&&ST.detail.uom?ST.detail.uom:"")+" · KES "+fmt(d.total_payment,2));
      if(submitNow && !d.submit_blocked){
        ST._dirty=false; ST.asg=null; ST.cells={}; ST.hours={}; ST.confirm={}; ST.detail=null;
        el("ac-asg").value=""; el("ac-detail").style.display="none";
        el("ac-grid").innerHTML='<div class="empty">Pick an assignment to load the grid.</div>';
        el("ac-varnote").textContent="";
        refresh(); loadAssignments();
      } else {
        // stay on the draft; reload detail so remaining/calendar refresh
        onAsg(ST.asg);
      }
    }
    sendSave(args);
  }

  function refresh(){
    if(!ST.detail){ el("o-people").textContent="0"; el("o-paid").textContent="0"; el("o-pay").textContent="—"; el("ac-varnote").textContent=""; el("b-acdraft").disabled=true; el("b-acsubmit").disabled=true; }
  }

  // ---- substitution modal ----
  function initSubModal(){
    var close=el("ac-sub-close"); if(close) close.onclick=closeSubModal;
    var cancel=el("ac-sub-cancel"); if(cancel) cancel.onclick=closeSubModal;
    var confirm=el("ac-sub-confirm"); if(confirm) confirm.onclick=confirmSub;
    var overlay=el("ac-submodal");
    if(overlay){ overlay.onclick=function(ev){ if(ev.target===overlay) closeSubModal(); }; }
    var dateInp=el("ac-sub-date");
    if(dateInp){ dateInp.onchange=syncStartHint; }
  }
  // ── RELEASE ──────────────────────────────────────────────────────────────
  function closeRelModal(){
    var m=el("ac-relmodal"); if(m) m.style.display="none";
    ST._relEmp=null; ST._relFor=null;
  }
  function openRelModal(a, emp, who){
    var m=el("ac-relmodal"); if(!m) return;
    ST._relEmp=emp; ST._relFor=ST.asg;
    el("ac-rel-name").textContent=who||emp;
    var d=el("ac-rel-date");
    d.min=a.from_date||""; d.max=a.to_date||"";
    d.value=(a.today && a.today>=a.from_date && a.today<=a.to_date) ? a.today : (a.to_date||"");
    el("ac-rel-go").disabled=!d.value;
    m.style.display="flex";
  }
  function wireRelModal(){
    var m=el("ac-relmodal"); if(!m) return;
    if(el("ac-rel-x")) el("ac-rel-x").onclick=closeRelModal;
    if(el("ac-rel-cancel")) el("ac-rel-cancel").onclick=closeRelModal;
    m.onclick=function(ev){ if(ev.target===m) closeRelModal(); };
    if(el("ac-rel-date")) el("ac-rel-date").onchange=function(){
      el("ac-rel-go").disabled=!el("ac-rel-date").value;
    };
    if(el("ac-rel-go")) el("ac-rel-go").onclick=function(){
      var when=el("ac-rel-date").value;
      if(!when){ toast("Pick the last day worked"); return; }
      el("ac-rel-go").disabled=true;
      var asg=ST._relFor;
      // one implementation of this write, on the assigner, called from here --
      // two copies of a mutation in two sandboxed scripts would drift
      call({action:"a_release", assignment:asg, employees:ST._relEmp,
            release_date:when}, "wm_assigner").then(function(d){
        if(d && d.error){ toast("Error: "+d.error); el("ac-rel-go").disabled=false; return; }
        closeRelModal();
        window.alert(d && d.message ? d.message : "Released.");
        refresh(); onAsg(asg);
      }).catch(function(e){
        toast(e && e.message ? e.message : "Could not release");
        el("ac-rel-go").disabled=false;
      });
    };
  }

  // ── ADD A WORKER ─────────────────────────────────────────────────────────
  // A search box and a list, not a prompt and not a <select>. The pool is the
  // farm's whole eligible workforce -- 229 on the assignment this was built
  // against -- and asking somebody to type a payroll number into a browser
  // prompt is not a picker.
  function closeAddModal(){
    var m=el("ac-addmodal"); if(m) m.style.display="none";
    ST._addPool=null; ST._addPick=null; ST._addFor=null;
  }
  function renderAddList(){
    var box=el("ac-add-list"); if(!box) return;
    var q=((el("ac-add-q")&&el("ac-add-q").value)||"").trim().toLowerCase();
    var pool=ST._addPool||[];
    var shown=pool.filter(function(c){
      if(!q) return true;
      return ((c.employee_name||"")+" "+c.name).toLowerCase().indexOf(q)>-1;
    });
    if(!shown.length){
      box.innerHTML='<div class="addempty">'+(pool.length?"Nobody matches that.":"No eligible worker to add.")+'</div>';
    } else {
      box.innerHTML=shown.slice(0,200).map(function(c){
        // "also on ..." is shown rather than hidden: with a split day allowed
        // these are pickable, and the reader should know what they are picking
        var tag=c.allocated_elsewhere
          ? '<span class="addtag">also on '+esc(c.allocated_task||c.allocated_asg||"another task")+'</span>' : '';
        return '<div class="addrow'+(ST._addPick===c.name?" sel":"")+'" data-add="'+esc(c.name)+'">'+
          '<span>'+esc(c.employee_name||c.name)+' <span class="addid">'+esc(c.name)+'</span></span>'+tag+'</div>';
      }).join("");
      box.querySelectorAll("[data-add]").forEach(function(row){
        row.onclick=function(){
          ST._addPick=row.getAttribute("data-add");
          renderAddList();
          var go=el("ac-add-go"); if(go) go.disabled=!(ST._addPick && el("ac-add-date").value);
        };
      });
    }
    var c=el("ac-add-count");
    if(c) c.textContent=shown.length+" of "+pool.length+" eligible"+(shown.length>200?" · showing 200":"");
  }
  function openAddModal(a){
    var m=el("ac-addmodal"); if(!m) return;
    ST._addFor=ST.asg; ST._addPick=null; ST._addPool=[];
    el("ac-add-q").value="";
    el("ac-add-date").value=a.from_date||"";
    el("ac-add-date").min=a.from_date||"";
    el("ac-add-date").max=a.to_date||"";
    el("ac-add-note").textContent="";
    el("ac-add-go").disabled=true;
    el("ac-add-list").innerHTML='<div class="addempty">Loading…</div>';
    m.style.display="flex";
    // the same candidate list the assigner's crew screen reads, so the two
    // screens cannot disagree about who is eligible
    call({action:"a_employees", farm:a.farm, from_date:a.from_date, to_date:a.to_date,
          exclude_assignment:ST.asg}, "wm_assigner").then(function(d){
      var onIt={};
      (a.workers||[]).forEach(function(w){ onIt[w.employee]=1; });
      ST._addPool=(d.employees||[]).filter(function(c){
        if(onIt[c.name]) return false;
        // busy elsewhere is offered only where a split day is allowed
        return d.allow_split_day ? true : !c.allocated_elsewhere;
      });
      if(!d.allow_split_day){
        el("ac-add-note").textContent="Workers already assigned elsewhere over these dates are not listed. Turn on 'Allow a worker's day to be split between tasks' in Settings to offer them.";
      }
      renderAddList();
    }).catch(function(e){
      el("ac-add-list").innerHTML='<div class="addempty">Could not load the worker list.</div>';
    });
  }
  function wireAddModal(){
    var m=el("ac-addmodal"); if(!m) return;
    if(el("ac-add-x")) el("ac-add-x").onclick=closeAddModal;
    if(el("ac-add-cancel")) el("ac-add-cancel").onclick=closeAddModal;
    m.onclick=function(ev){ if(ev.target===m) closeAddModal(); };
    if(el("ac-add-q")) el("ac-add-q").oninput=renderAddList;
    if(el("ac-add-date")) el("ac-add-date").onchange=function(){
      var go=el("ac-add-go"); if(go) go.disabled=!(ST._addPick && el("ac-add-date").value);
    };
    if(el("ac-add-go")) el("ac-add-go").onclick=function(){
      if(!ST._addPick){ toast("Pick a worker"); return; }
      var from=el("ac-add-date").value;
      if(!from){ toast("Pick the date they start"); return; }
      el("ac-add-go").disabled=true;
      call({action:"a_add_crew", assignment:ST._addFor, employees:ST._addPick,
            start_date:from}, "wm_assigner").then(function(r){
        if(r.error){ toast("Error: "+r.error); el("ac-add-go").disabled=false; return; }
        var notes=[];
        if(r.cap_warning) notes.push(r.cap_warning);
        if(r.split_warning) notes.push(r.split_warning);
        var asg=ST._addFor;
        closeAddModal();
        if(notes.length) window.alert((r.message||"Added.")+"\n\n\u2022 "+notes.join("\n\n\u2022 "));
        else toast(r.message||"Added to crew");
        refresh(); onAsg(asg);
      }).catch(function(e){
        toast("Could not add"); el("ac-add-go").disabled=false;
      });
    };
  }

  function closeSubModal(){ var m=el("ac-submodal"); if(m) m.style.display="none"; ST._subEmp=null; ST._subName=null; }
  function syncStartHint(){
    var d=el("ac-sub-date"); var s=el("ac-sub-starthint");
    if(d && s){ s.textContent = d.value ? ("Replacement starts "+d.value+" (same day).") : ""; }
  }
  function openSubModal(emp, name){
    if(!ST.asg){ toast("Load an assignment first"); return; }
    ST._subEmp=emp; ST._subName=name;
    var m=el("ac-submodal"); if(!m) return;
    el("ac-sub-outname").textContent=name||emp;
    // default changeover date = today, clamped to the assignment period
    var today=new Date();
    var iso=today.getFullYear()+"-"+pad(today.getMonth()+1)+"-"+pad(today.getDate());
    var a=ST.detail||{};
    if(a.from_date && iso < a.from_date) iso=a.from_date;
    if(a.to_date && iso > a.to_date) iso=a.to_date;
    var dinp=el("ac-sub-date");
    dinp.value=iso;
    if(a.from_date) dinp.min=a.from_date;
    if(a.to_date) dinp.max=a.to_date;
    syncStartHint();
    // load candidates (server already excludes on-roster + busy-elsewhere)
    var sel=el("ac-sub-rep");
    sel.innerHTML='<option value="">— loading candidates… —</option>';
    el("ac-sub-confirm").disabled=true;
    m.style.display="flex";
    call({action:"a_sub_candidates",assignment:ST.asg}).then(function(d){
      var cands=d.candidates||[];
      if(!cands.length){
        sel.innerHTML='<option value="">— no eligible replacements —</option>';
        el("ac-sub-note").textContent="No available Task Workers on this "+TX("top_singular","Farm").toLowerCase()+" (all are already assigned somewhere overlapping this period).";
        return;
      }
      sel.innerHTML='<option value="">— select replacement —</option>';
      cands.forEach(function(c){
        var o=document.createElement("option"); o.value=c.name; o.textContent=c.employee_name||c.name; sel.appendChild(o);
      });
      el("ac-sub-note").textContent=cands.length+" eligible Task Worker"+(cands.length===1?"":"s")+" (not on this plan, free for the period).";
      sel.onchange=function(){ el("ac-sub-confirm").disabled=!sel.value; };
    }).catch(function(e){
      sel.innerHTML='<option value="">— could not load —</option>';
      el("ac-sub-note").textContent="Failed to load candidates.";
    });
  }
  function confirmSub(){
    var rep=el("ac-sub-rep").value;
    var date=el("ac-sub-date").value;
    if(!ST._subEmp || !rep || !date){ toast("Pick a replacement and a changeover date"); return; }
    // same-day handoff: outgoing Left on `date`, replacement starts on the same `date`
    el("ac-sub-confirm").disabled=true;
    call({action:"a_substitute", assignment:ST.asg, outgoing:ST._subEmp, replacement:rep, left_date:date, start_date:date}).then(function(d){
      if(d.error){ toast("Error: "+d.error); el("ac-sub-confirm").disabled=false; return; }
      toast("Swapped — "+(ST._subName||ST._subEmp)+" out, replacement in from "+date+" · active now "+fmt(d.active_count));
      closeSubModal();
      // reload the grid: outgoing days close after `date`, replacement opens from `date`,
      // and any quantities already entered for the outgoing worker are preserved (server never touched actuals rows)
      onAsg(ST.asg);
    }).catch(function(e){ toast("Substitution failed"); el("ac-sub-confirm").disabled=false; });
  }

  // ---- calendar (confirmed days) ----
  function renderCalendar(a){
    var box=el("ac-cal"); if(!box) return;
    var from=a.from_date, to=a.to_date;
    if(!from||!to){ box.innerHTML=""; return; }
    var days=a.days||{}; var uom=a.uom||"";
    var start=new Date(from+"T00:00:00"), end=new Date(to+"T00:00:00");
    var totQ=0, totP=0, act=0, maxQ=0, best=null;
    Object.keys(days).forEach(function(k){
      var q=cnum(days[k].qty); totQ+=q; totP+=cnum(days[k].pay); act+=1;
      if(q>maxQ){ maxQ=q; best=k; }
    });
    var months="";
    var cur=new Date(start.getFullYear(),start.getMonth(),1);
    var last=new Date(end.getFullYear(),end.getMonth(),1);
    while(cur<=last){ months+=calMonth(cur.getFullYear(),cur.getMonth(),start,end,days,maxQ); cur=new Date(cur.getFullYear(),cur.getMonth()+1,1); }
    var head='<div class="cal-h">Daily activity</div>'+
      '<div class="cal-sum">'+
        '<span><b>'+act+'</b> confirmed day'+(act===1?'':'s')+'</span>'+
        '<span><b>'+fmt(totQ)+'</b> '+esc(uom)+'</span>'+
        '<span><b>KES '+fmt(totP)+'</b> paid</span>'+
        (act>0?('<span><b>'+fmt(totQ/act,1)+'</b> '+esc(uom)+'/day avg</span>'):'')+
        (best?('<span>best day <b>'+esc(best)+'</b> · '+fmt(maxQ)+' '+esc(uom)+'</span>'):'')+
      '</div>'+
      '<div class="cal-hint">Click any day in the period for details — confirmed output, crew availability and pay.</div>';
    box.innerHTML=head+months+'<div id="ac-daypanel"></div>';
    box.querySelectorAll("[data-cald]").forEach(function(c){
      c.onclick=function(){
        box.querySelectorAll("[data-cald]").forEach(function(x){ x.classList.remove("cal-sel"); });
        c.classList.add("cal-sel");
        renderDayPanel(a, c.getAttribute("data-cald"));
      };
    });
  }
  function calMonth(y,m,start,end,days,maxQ){
    var mn=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    var first=new Date(y,m,1), dow=first.getDay(), dim=new Date(y,m+1,0).getDate();
    var tn=new Date();
    var tISO=tn.getFullYear()+"-"+pad(tn.getMonth()+1)+"-"+pad(tn.getDate());
    var h='<div class="cal-m"><div class="cal-mt">'+mn[m]+' '+y+'</div><div class="cal-g">';
    ["S","M","T","W","T","F","S"].forEach(function(d){ h+='<div class="cal-dw">'+d+'</div>'; });
    for(var b=0;b<dow;b++) h+='<div></div>';
    for(var day=1;day<=dim;day++){
      var dt=new Date(y,m,day);
      var iso=dt.getFullYear()+"-"+pad(dt.getMonth()+1)+"-"+pad(day);
      var inP=(dt>=cstrip(start)&&dt<=cstrip(end));
      var rec=days[iso];
      var today=(iso===tISO)?" cal-today":"";
      if(!inP){ h+='<div class="cal-d out"><span class="cal-n">'+day+'</span></div>'; }
      else if(rec&&cnum(rec.qty)>0){
        var tier=maxQ>0?Math.min(4,Math.max(1,Math.ceil(cnum(rec.qty)/maxQ*4))):1;
        h+='<div class="cal-d has q'+tier+today+'" data-cald="'+iso+'"><span class="cal-n">'+day+'</span><span class="cal-q">'+fmt(rec.qty)+'</span><span class="cal-i">'+fmt(rec.workers)+'w · '+ckk(rec.pay)+'</span></div>';
      }
      else { h+='<div class="cal-d'+today+'" data-cald="'+iso+'"><span class="cal-n">'+day+'</span></div>'; }
    }
    return h+'</div></div>';
  }
  function renderDayPanel(a, iso){
    var p=el("ac-daypanel"); if(!p) return;
    var rec=(a.days||{})[iso]||null;
    var uom=a.uom||"";
    var dhead=dowShort(iso)+", "+dnum(iso)+" "+monLabel(iso)+" "+iso.slice(0,4);
    var h='<div class="dv">'+
      '<div class="dv-h"><b>'+esc(dhead)+'</b><span>'+esc(taskName(a.task))+' · '+esc(a.farm||"")+' · '+esc(blocksLbl(a))+'</span>'+
      '<a class="dv-desk" target="_blank" href="/app/work-management-actuals?assignment='+encodeURIComponent(ST.asg||"")+'">Open docs ↗</a></div>';
    h+='<div class="dv-figs">'+
      '<div class="dv-fig"><span>Confirmed</span><b>'+(rec?fmt(rec.qty):0)+' '+esc(uom)+'</b></div>'+
      '<div class="dv-fig"><span>Workers</span><b>'+(rec?fmt(rec.workers):0)+'</b></div>'+
      '<div class="dv-fig"><span>Pay</span><b>KES '+(rec?fmt(rec.pay):0)+'</b></div>'+
      '<div class="dv-fig"><span>Documents</span><b>'+(rec?fmt(rec.entries||0):0)+'</b></div>'+
    '</div>';
    var confRows=(a.day_workers||{})[iso]||[];
    var confMap={}; confRows.forEach(function(c){ confMap[c.employee]=c; });
    var workers=a.workers||[];
    if(workers.length || confRows.length){
      var rows="", anyDraft=false, anyConf=confRows.length>0, seen={};
      workers.forEach(function(w){
        seen[w.employee]=1;
        var stTxt, stCls;
        if(w.start_date && iso<w.start_date){ stTxt="not started"; stCls="mut"; }
        else if((w.status||"")==="Left" && w.left_date && iso>w.left_date){ stTxt="left"; stCls="bad"; }
        else if(leaveDay(w,iso)){ stTxt="approved leave"; stCls="warn"; }
        else if(offDay(w,iso)){ stTxt="rest day"; stCls="mut"; }
        else if(leavePendingDay(w,iso)){ stTxt="pending leave"; stCls="warn"; }
        else { stTxt="available"; stCls="ok"; }
        var q=ST.cells[ck(w.employee,iso)];
        if(q>0) anyDraft=true;
        var cf=confMap[w.employee];
        var cq=cf?cf.qty:0;
        var isTW=isTaskWorker(w);
        rows+='<tr><td>'+esc(w.employee_name||w.employee)+(isTW?'':' <span class="mini">salaried</span>')+'</td>'+
          '<td><span class="dv-st '+stCls+'">'+stTxt+'</span></td>'+
          '<td class="n">'+(cq>0?fmt(cq):"—")+'</td>'+
          '<td class="n">'+(cq>0&&isTW?fmt(cq*(a.rate||0)):"—")+'</td>'+
          '<td class="n">'+(q>0?fmt(q):"—")+'</td></tr>';
      });
      confRows.forEach(function(c){
        if(seen[c.employee]) return;
        var isTW=isTaskWorker(c);
        rows+='<tr><td>'+esc(c.name||c.employee)+(isTW?'':' <span class="mini">salaried</span>')+' <span class="mini">off roster</span></td>'+
          '<td><span class="dv-st mut">worked, since replaced</span></td>'+
          '<td class="n">'+fmt(c.qty)+'</td>'+
          '<td class="n">'+(isTW?fmt(c.qty*(a.rate||0)):"—")+'</td>'+
          '<td class="n">—</td></tr>';
      });
      h+='<div class="dv-sec">Crew on this day'+(anyConf?' — confirmed output per worker':'')+(anyDraft?' · includes unsaved draft entries':'')+'</div>'+
        '<div class="dv-tscroll"><table class="dv-t"><thead><tr><th>Worker</th><th>Status</th><th class="n">Confirmed ('+esc(uom)+')</th><th class="n">Confirmed pay KES</th><th class="n">This draft ('+esc(uom)+')</th></tr></thead><tbody>'+rows+'</tbody></table></div>';
    }
    if(!rec){ h+='<div class="dv-note">No confirmed actuals on this day yet — highlighted (green) days carry confirmed output.</div>'; }
    h+='</div>';
    p.innerHTML=h;
    if(p.scrollIntoView) p.scrollIntoView({behavior:"smooth",block:"nearest"});
  }
  function cstrip(d){ return new Date(d.getFullYear(),d.getMonth(),d.getDate()); }
  function cnum(n){ n=parseFloat(n); return isNaN(n)?0:n; }
  function ckk(n){ n=cnum(n); if(n>=1000) return (n/1000).toLocaleString("en-KE",{maximumFractionDigits:1})+"k"; return fmt(n); }

  // ---- My Actuals + approvals ----
  function stateTag(s){
    if(s==="Confirmed") return '<span class="tag confirmed">Confirmed</span>';
    if(s==="Pending HR Head") return '<span class="tag hr">HR</span>';
    if(s==="Pending GM") return '<span class="tag gm">GM</span>';
    if(s==="Rejected") return '<span class="tag rej">Rejected</span>';
    return '<span class="tag">'+esc(s||"Draft")+'</span>';
  }
  function loadMine(){
    var b=el("acmine-body"); b.className="loading"; b.innerHTML="Loading…";
    call({action:"act_my"}).then(function(d){
      var rows=d.actuals||[];
      if(!rows.length){ b.className=""; b.innerHTML='<div class="empty">No actuals yet.</div>'; return; }
      var sts={}; rows.forEach(function(r){ if(r.workflow_state) sts[r.workflow_state]=1; });
      b.className="";
      b.innerHTML='<div class="note" style="margin-bottom:8px">Draft or rejected records are editable — click a row to resume entering day by day.</div>'
        + fbar(rows,{dates:true,statuses:Object.keys(sts).sort(),ph:"Search ref, "+TX("top_singular","Farm").toLowerCase()+", task…"});
      fwire(b, rows, function(r){
        return {farm:r.farm||"", status:r.workflow_state||"", date:isodate(r.entry_date),
                hay:((r.name||"")+" "+(r.farm||"")+" "+taskName(r.task)).toLowerCase()};
      }, function(body, list){
        if(!list.length){ body.innerHTML='<div class="empty">Nothing matches these filters.</div>'; return; }
        var h='<table><thead><tr><th>Ref</th><th>Date</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th class="n">Qty</th><th class="n">Paid</th><th class="n">Payment KES</th><th>Status</th><th></th></tr></thead><tbody>';
        list.forEach(function(r, i){
          var editable = (r.workflow_state==="Draft" || r.workflow_state==="Rejected");
          var editcell = editable ? '<span class="editlink" data-asg="'+esc(r.assignment)+'">Edit →</span>' : '';
          // not yet confirmed: may be deleted (a duplicate, the wrong plan), with a reason
          if(r.workflow_state!=="CONFIRMED") editcell+=' <button class="btn" data-actdel="'+esc(r.name)+'" title="Delete this record, e.g. a duplicate. A copy is kept in the farm history." style="padding:2px 8px;font-size:11px">Delete</button>';
          h+='<tr data-x="'+i+'"><td>'+esc(r.name)+'</td><td>'+esc(isodate(r.entry_date)||"—")+'</td><td>'+esc(r.farm)+'</td><td>'+esc(taskName(r.task))+'</td><td class="n m">'+fmt(r.total_actual_qty)+'</td><td class="n m">'+fmt(r.payroll_people)+'</td><td class="n m">'+fmt(r.total_payment)+'</td><td>'+stateTag(r.workflow_state)+qualityTag(r)+'</td><td>'+editcell+'</td></tr>';
        });
        body.innerHTML=h+'</tbody></table>';
        body.querySelectorAll(".editlink").forEach(function(elk){
          elk.style.cursor="pointer";
          elk.onclick=function(ev){ ev.stopPropagation(); var asg=elk.getAttribute("data-asg"); if(asg) resumeActual(asg); };
        });
        body.querySelectorAll("[data-actdel]").forEach(function(btn){
          btn.onclick=function(ev){
            ev.stopPropagation();
            var nm=btn.getAttribute("data-actdel");
            askReason("Delete actuals "+nm+"?", "A copy is kept in the farm history. Why is it being deleted (e.g. a duplicate of WMAC-…)?", "Delete", function(why, done){
              call({action:"act_delete", name:nm, reason:why}).then(function(d){
                if(d.error){ done(d.error); return; }
                done(); toast(nm+" deleted"); loadMine();
              }).catch(function(){ done("Delete failed"); });
            });
          };
        });
        wireExpand(body, 9, function(i){
          var r=list[i];
          return '<div class="dv-h"><b>'+esc(r.name)+'</b><span>'+esc(r.farm||"")+' · '+esc(taskName(r.task))+'</span></div>'+
            rowFigs([["Entry date",esc(isodate(r.entry_date))],["Quantity",fmt(r.total_actual_qty)],["People (all)",fmt(r.actual_people)],["Paid workers",fmt(r.payroll_people)],["Payment KES",fmt(r.total_payment)],["Cost variance",r.cost_variance!=null?fmt(r.cost_variance):""],["Status",esc(r.workflow_state)]])+
            '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">'+deskA("Open actuals doc","work-management-actuals",r.name)+deskA("Open assignment","work-management-assigner",r.assignment)+'</div>';
        });
      });
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load.</div>'; });
  }
  function loadRejected(){
    var b=el("acrej-body"); if(!b) return; b.className="loading"; b.innerHTML="Loading…";
    call({action:"act_rejected"}).then(function(d){
      var rows=d.actuals||[];
      var me=(ST.roles&&ST.roles.user)||"";
      var gm=!!d.is_gm;
      if(!rows.length){ b.className=""; b.innerHTML='<div class="empty">'+(gm?'No rejected actuals.':'Nothing rejected — you’re all clear.')+'</div>'; return; }
      b.className="";
      b.innerHTML='<div class="note" style="margin-bottom:8px">'+(gm
          ? 'Every rejected actual, from every clerk. Whoever entered one fixes and resubmits it; you can open the document or assignment to see it.'
          : 'These actuals were rejected. Click <b>Edit</b> to adjust the daily quantities and resubmit for approval.')+'</div>'
        + fbar(rows,{dates:true,ph:"Search ref, "+TX("top_singular","Farm").toLowerCase()+", task"+(gm?", entered by":"")+"…"});
      fwire(b, rows, function(r){
        return {farm:r.farm||"", status:"", date:isodate(r.entry_date),
                hay:((r.name||"")+" "+(r.farm||"")+" "+taskName(r.task)+" "+(r.entered_by||"")+" "+(r.rejected_by||"")).toLowerCase()};
      }, function(body, list){
        if(!list.length){ body.innerHTML='<div class="empty">Nothing matches these filters.</div>'; return; }
        var h='<table><thead><tr><th>Ref</th><th>Date</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th class="n">Qty</th><th class="n">Paid</th><th class="n">Payment KES</th>'+(gm?'<th>Entered by</th>':'')+'<th>Rejected by</th><th></th></tr></thead><tbody>';
        list.forEach(function(r, i){
          var mine=(r.entered_by===me);
          h+='<tr data-x="'+i+'"><td>'+esc(r.name)+'</td><td>'+esc(isodate(r.entry_date)||"—")+'</td><td>'+esc(r.farm)+'</td><td>'+esc(taskName(r.task))+'</td><td class="n m">'+fmt(r.total_actual_qty)+'</td><td class="n m">'+fmt(r.payroll_people)+'</td><td class="n m">'+fmt(r.total_payment)+'</td>'+
             (gm?'<td>'+esc((r.entered_by||"—").split("@")[0])+'</td>':'')+
             '<td>'+esc(r.rejected_by?r.rejected_by.split("@")[0]:"—")+(r.rejected_on?'<div style="font-size:9px;color:#94a3b8">'+esc(r.rejected_on)+'</div>':'')+'</td>'+
             '<td>'+(mine?'<span class="editlink" data-asg="'+esc(r.assignment)+'">Edit &amp; resubmit →</span>':'')+'</td></tr>';
        });
        body.innerHTML=h+'</tbody></table>';
        body.querySelectorAll(".editlink").forEach(function(elk){
          elk.style.cursor="pointer";
          elk.onclick=function(ev){ ev.stopPropagation(); resumeActual(elk.getAttribute("data-asg")); };
        });
        wireExpand(body, gm?10:9, function(i){
          var r=list[i];
          return '<div class="dv-h"><b>'+esc(r.name)+'</b><span>'+esc(r.farm||"")+' · '+esc(taskName(r.task))+'</span></div>'+
            rowFigs([["Entry date",esc(isodate(r.entry_date))],["Quantity",fmt(r.total_actual_qty)],["People (all)",fmt(r.actual_people)],["Paid workers",fmt(r.payroll_people)],["Payment KES",fmt(r.total_payment)],["Entered by",esc(r.entered_by||"—")],["Rejected by",esc(r.rejected_by||"—")],["Rejected on",esc(r.rejected_on||"—")]])+
            '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">'+deskA("Open actuals doc","work-management-actuals",r.name)+deskA("Open assignment","work-management-assigner",r.assignment)+'</div>';
        });
      });
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load.</div>'; });
  }
  // A reason, asked in the page rather than in a browser dialog box.
  // onOk(text, done) -- call done() to close, or
  // done(message) to keep the box open and show why it failed.
  function askReason(title, hint, okLabel, onOk){
    var old=el("ac-askbox"); if(old) old.parentNode.removeChild(old);
    var w=document.createElement("div"); w.id="ac-askbox";
    w.style.cssText="position:fixed;inset:0;background:rgba(15,23,42,.35);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px";
    w.innerHTML='<div style="background:#fff;border-radius:12px;max-width:420px;width:100%;padding:18px 18px 14px;box-shadow:0 12px 40px rgba(0,0,0,.2)">'+
      '<div style="font-weight:650;margin-bottom:4px">'+esc(title)+'</div>'+
      '<div style="font-size:12px;color:#64748b;margin-bottom:8px">'+esc(hint)+'</div>'+
      '<textarea id="ac-askt" rows="3" style="width:100%;box-sizing:border-box;font:inherit;padding:8px;border:1px solid #cbd5e1;border-radius:8px"></textarea>'+
      '<div id="ac-aske" style="color:#b91c1c;font-size:12px;min-height:16px;margin-top:4px"></div>'+
      '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:6px"><button type="button" class="btn" id="ac-askno">Cancel</button>'+
      '<button type="button" class="btn solid" id="ac-askok">'+esc(okLabel)+'</button></div></div>';
    // inside the page root, where the screen's fonts and buttons are styled
    (el("acp")||document.body).appendChild(w);
    var t=el("ac-askt"), e=el("ac-aske"), ok=el("ac-askok");
    function close(){ if(w.parentNode) w.parentNode.removeChild(w); }
    el("ac-askno").onclick=close;
    w.onclick=function(ev){ if(ev.target===w) close(); };
    ok.onclick=function(){
      var v=(t.value||"").trim();
      if(!v){ e.textContent="A reason is needed."; t.focus(); return; }
      ok.disabled=true; e.textContent="";
      onOk(v, function(err){ if(err){ e.textContent=err; ok.disabled=false; } else close(); });
    };
    t.focus();
  }
  // OFF-DAY REQUESTS: workers called in on a rest day, waiting for this farm's
  // Farm Manager (or the GM). Approving opens that one worker's cell for that
  // date on the assignment's grid; nothing else changes.
  function loadOffDayRequests(){
    var b=el("acappr-body"); if(!b) return; b.className="loading"; b.innerHTML="Loading…";
    call({action:"od_pending"}).then(function(d){
      var rows=d.pending||[];
      b.className="";
      if(!rows.length){ b.innerHTML='<div class="empty">No off-day requests awaiting you.</div>'; return; }
      var h='<div class="note" style="margin-bottom:8px">Workers called in on their rest day or holiday. Approve to let their work that day be recorded on the assignment; the actuals still go through the normal approvals after.</div>'+
        '<table><thead><tr><th>Worker</th><th>Off day</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th>Assignment</th><th>Why</th><th>Asked by</th><th>Action</th></tr></thead><tbody>';
      rows.forEach(function(r){
        h+='<tr><td><b>'+esc(r.employee_name||r.employee)+'</b><div style="font-size:9px;color:#94a3b8">'+esc(r.employee)+'</div></td>'+
           '<td>'+esc(dowShortIso(r.work_date))+' '+esc(isodate(r.work_date))+'</td><td>'+esc(r.farm||"")+'</td><td>'+esc(taskName(r.task))+'</td>'+
           '<td>'+esc(r.assignment||"")+'</td><td style="max-width:240px;white-space:normal">'+esc(r.reason||"")+'</td>'+
           '<td>'+esc(r.requested_by||"")+'<div style="font-size:9px;color:#94a3b8">'+esc(String(r.requested_on||"").slice(0,16))+'</div></td>'+
           '<td><div class="ib"><button class="btn solid" data-odok="'+esc(r.name)+'">Approve</button><button class="btn" data-odno="'+esc(r.name)+'">Reject</button></div></td></tr>';
      });
      b.innerHTML=h+'</tbody></table>';
      function decide(btn, nm, decision, note, done){
        btn.disabled=true;
        call({action:"od_decide", name:nm, decision:decision, note:note||""}).then(function(x){
          if(x.error){ btn.disabled=false; if(done) done(x.error); else toast(x.error); return; }
          if(done) done();
          loadOffDayRequests();
        }).catch(function(e){ btn.disabled=false; if(done) done(e.message); else toast(e.message); });
      }
      b.querySelectorAll("[data-odok]").forEach(function(btn){ btn.onclick=function(){ decide(btn, btn.getAttribute("data-odok"), "Approved"); }; });
      b.querySelectorAll("[data-odno]").forEach(function(btn){ btn.onclick=function(){
        askReason("Reject this off-day request", "Why is it rejected? The person who asked sees this on the grid.", "Reject", function(why, done){
          decide(btn, btn.getAttribute("data-odno"), "Rejected", why, done);
        });
      }; });
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load off-day requests.</div>'; });
  }
  function dowShortIso(iso){ return iso ? dowShort(String(iso).slice(0,10)) : ""; }
  function loadCloseRequests(){
    var b=el("acappr-body"); if(!b) return; b.className="loading"; b.innerHTML="Loading…";
    call({action:"act_close_pending"}).then(function(d){
      if(d.not_gm){ b.className=""; b.innerHTML='<div class="empty">Only farm managers and the General Manager see close requests.</div>'; return; }
      var rows=d.pending||[];
      if(!rows.length){ b.className=""; b.innerHTML='<div class="empty">No close requests awaiting you.</div>'; return; }
      b.className="";
      b.innerHTML='<div class="note" style="margin-bottom:8px">Plans someone has asked to close early. Each request goes to the plan\'s farm manager, who rates the work and closes it (the GM can step in on any farm). Approving confirms open actuals, caps the plan (target kept), and frees the workers.</div>'
        + fbar(rows,{dates:true,ph:"Search plan, "+TX("top_singular","Farm").toLowerCase()+", "+TX("unit_singular","Block").toLowerCase()+", task…"});
      fwire(b, rows, function(r){
        return {farm:r.farm||"", status:"", date:isodate(r.custom_close_request_date),
                hay:((r.name||"")+" "+(r.farm||"")+" "+(r.block_section||"")+" "+taskName(r.task)+" "+(r.custom_close_requested_by||"")).toLowerCase()};
      }, function(body, list){
      if(!list.length){ body.innerHTML='<div class="empty">Nothing matches these filters.</div>'; return; }
      var h='<table><thead><tr><th>Plan</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>'+esc(TX("unit_singular","Block"))+'</th><th>Task</th><th class="n">Target</th><th class="n">Done</th><th class="n">Remaining</th><th>Requested by</th><th>Reason</th><th>Action</th></tr></thead><tbody>';
      list.forEach(function(r, i){
        h+='<tr data-x="'+i+'"><td>'+esc(r.name)+'</td><td>'+esc(r.farm)+'</td><td>'+esc(lbl(r.block_section))+'</td><td>'+esc(taskName(r.task))+'</td>'+
           '<td class="n m">'+fmt(r.quantity)+' '+esc(r.uom||"")+'</td>'+
           '<td class="n m">'+fmt(r.fulfilled_qty)+((r.confirmed_qty!=null&&r.confirmed_qty<r.fulfilled_qty)?'<div style="font-size:9px;color:#a06000">'+fmt(r.confirmed_qty)+' confirmed</div>':'')+'</td>'+
           '<td class="n m">'+fmt(r.remaining_qty)+'</td>'+
           '<td>'+esc(r.custom_close_requested_by||"—")+'<div style="font-size:9px;color:#94a3b8">'+esc(r.custom_close_request_date||"")+'</div>'+(r.waiting_for?'<div style="font-size:9px;color:#a06000">waiting for '+esc(r.waiting_for==="GM"?"the GM":"the farm manager")+'</div>':'')+'</td>'+
           '<td style="max-width:220px;white-space:normal">'+esc(r.custom_close_reason||"—")+(r.custom_close_request_rating?'<div style="font-size:10px;color:#555">rated '+esc(r.custom_close_request_rating)+'</div>':'')+'</td>'+
           '<td><div class="ib"><button class="btn solid" data-cl="'+esc(r.name)+'">'+(r.waiting_for==="Farm Manager"?'Rate &amp; close':'Approve &amp; close')+'</button><button class="btn" data-clrej="'+esc(r.name)+'">Reject</button></div></td></tr>';
      });
      body.innerHTML=h+'</tbody></table>';
      wireExpand(body, 10, function(i){
        var r=list[i];
        return '<div class="dv-h"><b>'+esc(r.name)+'</b><span>'+esc(r.farm||"")+' · '+esc(taskName(r.task))+' · '+esc(lbl(r.block_section))+'</span></div>'+
          rowFigs([["Target",fmt(r.quantity)+' '+esc(r.uom||"")],["Done",fmt(r.fulfilled_qty)+((r.confirmed_qty!=null&&r.confirmed_qty<r.fulfilled_qty)?' ('+fmt(r.confirmed_qty)+' confirmed)':'')],["Remaining",fmt(r.remaining_qty)],["Requested by",esc(r.custom_close_requested_by||"—")],["Requested on",esc(r.custom_close_request_date||"—")]])+
          (r.custom_close_reason?('<div class="dv-note">Reason: '+esc(r.custom_close_reason)+'</div>'):'')+
          '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">'+deskA("Open plan","work-management-planner",r.name)+'</div>';
      });
      body.querySelectorAll("[data-clrej]").forEach(function(btn){
        btn.onclick=function(ev){ ev.stopPropagation(); openPlanModal("reject", btn.getAttribute("data-clrej")); };
      });
      body.querySelectorAll("[data-cl]").forEach(function(btn){
        btn.onclick=function(ev){
          if(ev) ev.stopPropagation();
          var plan=btn.getAttribute("data-cl");
          var r=list.filter(function(x){ return x.name===plan; })[0]||{};
          openPlanModal("approve", plan, r.custom_close_reason||"", r.custom_close_request_rating||"");
        };
      });
      });
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load close requests.</div>'; });
  }
  function loadClosedPlans(){
    var b=el("acappr-body"); if(!b) return; b.className="loading"; b.innerHTML="Loading…";
    call({action:"act_closed_list"}).then(function(d){
      if(d.not_gm){ b.className=""; b.innerHTML='<div class="empty">Only the General Manager sees closed plans.</div>'; return; }
      var rows=d.closed||[];
      if(!rows.length){ b.className=""; b.innerHTML='<div class="empty">No plans have been closed early.</div>'; return; }
      b.className="";
      b.innerHTML='<div class="note" style="margin-bottom:8px">Plans closed before reaching target. Reopening lets entry continue; actuals the close confirmed stay confirmed and released workers stay released.</div>'
        + fbar(rows,{dates:true,ph:"Search plan, "+TX("top_singular","Farm").toLowerCase()+", "+TX("unit_singular","Block").toLowerCase()+", task…"});
      fwire(b, rows, function(r){
        return {farm:r.farm||"", status:"", date:isodate(r.custom_closed_date),
                hay:((r.name||"")+" "+(r.farm||"")+" "+(r.block_section||"")+" "+taskName(r.task)+" "+(r.custom_closed_by||"")).toLowerCase()};
      }, function(body, list){
        if(!list.length){ body.innerHTML='<div class="empty">Nothing matches these filters.</div>'; return; }
        var h='<table><thead><tr><th>Plan</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>'+esc(TX("unit_singular","Block"))+'</th><th>Task</th><th class="n">Target</th><th class="n">Done</th><th>Closed by</th><th>Reason</th><th>Action</th></tr></thead><tbody>';
        list.forEach(function(r, i){
          h+='<tr data-x="'+i+'"><td>'+esc(r.name)+'</td><td>'+esc(r.farm)+'</td><td>'+esc(lbl(r.block_section))+'</td><td>'+esc(taskName(r.task))+'</td>'+
             '<td class="n m">'+fmt(r.quantity)+' '+esc(r.uom||"")+'</td>'+
             '<td class="n m">'+fmt(r.fulfilled_qty)+'</td>'+
             '<td>'+esc(r.custom_closed_by||"—")+'<div style="font-size:9px;color:#94a3b8">'+esc(r.custom_closed_date||"")+'</div></td>'+
             '<td style="max-width:220px;white-space:normal">'+esc(r.custom_close_reason||"—")+'</td>'+
             '<td><div class="ib"><button class="btn" data-reopen="'+esc(r.name)+'">Reopen</button></div></td></tr>';
        });
        body.innerHTML=h+'</tbody></table>';
        wireExpand(body, 9, function(i){
          var r=list[i];
          return '<div class="dv-h"><b>'+esc(r.name)+'</b><span>'+esc(r.farm||"")+' · '+esc(taskName(r.task))+' · '+esc(lbl(r.block_section))+'</span></div>'+
            rowFigs([["Target",fmt(r.quantity)+' '+esc(r.uom||"")],["Done",fmt(r.fulfilled_qty)],["Remaining",fmt(r.remaining_qty)],["Closed by",esc(r.custom_closed_by||"—")],["Closed on",esc(r.custom_closed_date||"—")]])+
            (r.custom_close_reason?('<div class="dv-note">Reason: '+esc(r.custom_close_reason)+'</div>'):'')+
            '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">'+deskA("Open plan","work-management-planner",r.name)+'</div>';
        });
        body.querySelectorAll("[data-reopen]").forEach(function(btn){
          btn.onclick=function(ev){ ev.stopPropagation(); openPlanModal("reopen", btn.getAttribute("data-reopen")); };
        });
      });
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load closed plans.</div>'; });
  }
  function loadStage(bodyId, stage, approveAction){
    var b=el(bodyId); b.className="loading"; b.innerHTML="Loading…";
    call({action:"act_pending",stage:stage}).then(function(d){
      var rows=d.pending||[];
      if(!rows.length){ b.className=""; b.innerHTML='<div class="empty">Nothing at this stage.</div>'; return; }
      b.className="";
      b.innerHTML=fbar(rows,{dates:true,ph:"Search ref, "+TX("top_singular","Farm").toLowerCase()+", task, entered by…"});
      fwire(b, rows, function(r){
        return {farm:r.farm||"", status:"", date:isodate(r.entry_date),
                hay:((r.name||"")+" "+(r.farm||"")+" "+(r.block_section||"")+" "+taskName(r.task)+" "+(r.entered_by||"")).toLowerCase()};
      }, function(body, list){
        if(!list.length){ body.innerHTML='<div class="empty">Nothing matches these filters.</div>'; return; }
        var h='<table><thead><tr><th>Ref</th><th>Date</th><th>'+esc(TX("top_singular","Farm"))+'</th><th>Task</th><th class="n">Qty</th><th class="n">Paid</th><th class="n">Payment KES</th><th>By</th><th>Action</th></tr></thead><tbody>';
        list.forEach(function(r, i){
          h+='<tr data-x="'+i+'"><td>'+esc(r.name)+'</td><td>'+esc(isodate(r.entry_date)||"—")+'</td><td>'+esc(r.farm)+'</td><td>'+esc(taskName(r.task))+'</td><td class="n m">'+fmt(r.total_actual_qty!=null?r.total_actual_qty:r.actual_people)+'</td><td class="n m">'+fmt(r.payroll_people)+'</td><td class="n m">'+fmt(r.total_payment)+'</td><td>'+esc((r.entered_by||"").split("@")[0])+'</td><td><div class="ib"><button class="btn" data-edit="'+esc(r.assignment||"")+'" data-doc="'+esc(r.name)+'">Edit</button>'+
          ((r.od_waiting||[]).length
            ? '<button class="btn solid" disabled title="An off-day request on this assignment is waiting: '+esc(r.od_waiting.join(", "))+'. Decide it under Off-day Requests first." style="opacity:.45;cursor:not-allowed">Approve</button>'
            : '<button class="btn solid" data-app="'+esc(r.name)+'">Approve</button>')+'<button class="btn" data-rej="'+esc(r.name)+'">Reject</button></div></td></tr>';
        });
        body.innerHTML=h+'</tbody></table>';
        wireExpand(body, 9, function(i){
          var r=list[i];
          return '<div class="dv-h"><b>'+esc(r.name)+'</b><span>'+esc(r.farm||"")+' · '+esc(taskName(r.task))+(r.block_section?(' · '+esc(lbl(r.block_section))):'')+'</span></div>'+
            rowFigs([["Entry date",esc(isodate(r.entry_date))],["Quantity",fmt(r.total_actual_qty)],["People (all)",fmt(r.actual_people)],["Planned people",fmt(r.planned_people)],["Paid workers",fmt(r.payroll_people)],["Payment KES",fmt(r.total_payment)],["Planned cost",fmt(r.planned_cost)],["Cost variance",r.cost_variance!=null?fmt(r.cost_variance):""],["Entered by",esc((r.entered_by||"").split("@")[0])],["Team leader",esc((r.team_leader||"").split("@")[0])]])+
            '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">'+deskA("Open actuals doc","work-management-actuals",r.name)+deskA("Open assignment","work-management-assigner",r.assignment)+'</div>';
        });
        body.querySelectorAll("[data-app]").forEach(function(btn){ btn.onclick=function(ev){
          if(ev) ev.stopPropagation();
          var nm=btn.getAttribute("data-app");
          if(approveAction!=="act_fm_approve"){ act(approveAction, nm, bodyId, stage, approveAction); return; }
          // QUALITY: this approval scores the work. 3 - Rework flags it to be
          // redone (and needs a note); it does not hold up the approval or the pay.
          var ib=btn.parentNode;
          ib.innerHTML='<select class="q-sc" title="Quality of this work"><option value="">Quality…</option>'+
            '<option value="1">1 – Good</option><option value="2">2 – Fair</option><option value="3">3 – Rework</option></select>'+
            '<input class="q-nt" type="text" placeholder="Note (needed for rework)" style="width:150px">'+
            '<button class="btn solid q-ok">Approve</button><button class="btn q-no">Cancel</button>';
          ib.onclick=function(e2){ e2.stopPropagation(); };
          ib.querySelector(".q-no").onclick=function(){ loadStage(bodyId, stage, approveAction); };
          ib.querySelector(".q-ok").onclick=function(){
            var sc=ib.querySelector(".q-sc").value, nt=(ib.querySelector(".q-nt").value||"").trim();
            if(!sc){ toast("Pick a quality score first"); return; }
            if(sc==="3" && !nt){ toast("Say what has to be redone"); return; }
            ib.querySelector(".q-ok").disabled=true;
            act(approveAction, nm, bodyId, stage, approveAction, {quality_score:sc, quality_note:nt});
          };
        }; });
        body.querySelectorAll("[data-rej]").forEach(function(btn){ btn.onclick=function(ev){
          if(ev) ev.stopPropagation();
          // whoever has to correct it needs to know what is wrong with it
          var nm=btn.getAttribute("data-rej"), ib=btn.parentNode;
          ib.innerHTML='<input class="rj-why" type="text" placeholder="What is wrong with it?" style="width:190px">'+
            '<button class="btn solid rj-ok">Reject</button><button class="btn rj-no">Cancel</button>';
          ib.onclick=function(e2){ e2.stopPropagation(); };
          ib.querySelector(".rj-why").focus();
          ib.querySelector(".rj-no").onclick=function(){ loadStage(bodyId, stage, approveAction); };
          ib.querySelector(".rj-ok").onclick=function(){
            var why=(ib.querySelector(".rj-why").value||"").trim();
            if(!why){ toast("Say what is wrong with it"); return; }
            this.disabled=true;
            act("act_reject", nm, bodyId, stage, approveAction, {reason:why});
          };
        }; });
        body.querySelectorAll("[data-edit]").forEach(function(btn){ btn.onclick=function(){ var asg=btn.getAttribute("data-edit"); if(!asg){ toast("No assignment link on this record"); return; } openActualForEdit(asg, btn.getAttribute("data-doc"), stage); }; });
      });
    }).catch(function(e){ b.className=""; b.innerHTML='<div class="empty">Could not load.</div>'; });
  }
  // the approver's quality score, where one was given: 3 - Rework carries the
  // note saying what has to be redone
  function qualityTag(r){
    if(!r.quality_score) return "";
    var k=String(r.quality_score).charAt(0);
    var c=k==="1"?"#0a7a43":k==="2"?"#a06000":"#b91c1c";
    return ' <span title="'+esc(r.quality_note||"")+'" style="font-size:10px;font-weight:600;color:'+c+'">'+
           esc(String(r.quality_score).replace(/^\d - /,""))+'</span>';
  }
  function act(which,name,bodyId,stage,approveAction,extra){
    var args={action:which,name:name};
    if(extra){ for(var k in extra){ args[k]=extra[k]; } }
    call(args).then(function(d){
      if(d.error){ toast("Error: "+d.error); loadStage(bodyId, stage, approveAction); return; }
      toast(name+" → "+d.workflow_state);
      loadStage(bodyId, stage, approveAction);
    }).catch(function(e){ toast(e&&e.message?e.message:"Action failed"); loadStage(bodyId, stage, approveAction); });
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
    var got = call({action:"task_names"}, "wm_dashboard").then(function(d){
      TASK_NAMES = (d && d.task_names) || {};
    }).catch(function(){});
    return Promise.race([got, new Promise(function(done){
      setTimeout(done, TASK_NAMES_WAIT);
    })]);
  }

  // ===================================================================
  // HISTORY. One farm, all time, every status -- including work that was never
  // paid and rejected records that were deleted. Per employee, per activity, and
  // a month calendar. Export downloads what is on screen as CSV (opens in Excel).
  // ===================================================================
  var HS = { farm:"", view:"emp", emp:"", task:"", month:"", rows:[], cols:[], name:"" };
  function loadHistory(){
    var fs=el("hs-farm"); if(!fs) return;
    if(!fs.options.length){
      ((ST.ws&&ST.ws.view_farms)||[]).forEach(function(f){ var o=document.createElement("option"); o.value=f; o.textContent=f; fs.appendChild(o); });
      var mine=((ST.ws&&ST.ws.manage_farms)||[]);
      if(mine.length===1) fs.value=mine[0];
      fs.onchange=function(){ HS.farm=this.value; HS.emp=""; HS.task=""; hsRender(); };
      HS.farm=fs.value; HS.month=new Date().toISOString().slice(0,7);
      document.querySelectorAll("#hs-views [data-v]").forEach(function(b){
        b.onclick=function(){ HS.view=b.getAttribute("data-v");
          document.querySelectorAll("#hs-views [data-v]").forEach(function(x){ x.classList.toggle("on", x===b); });
          hsRender(); };
      });
      el("hs-export").onclick=hsExport;
    }
    hsRender();
  }
  function hsTable(cols, rows){
    HS.cols=cols; HS.rows=rows;
    if(!rows.length) return '<div class="empty" style="margin-top:10px">Nothing recorded.</div>';
    var t='<table><thead><tr>'+cols.map(function(c){ return '<th'+(c.n?' class="n"':'')+'>'+esc(c.h)+'</th>'; }).join("")+'</tr></thead><tbody>';
    rows.forEach(function(r){
      t+='<tr'+(r._cls?' class="'+r._cls+'"':'')+'>'+cols.map(function(c){
        var v=c.f?c.f(r):r[c.k];
        return '<td'+(c.n?' class="n m"':'')+'>'+(c.html?v:(c.n?fmt(v,c.d||0):esc(v==null?"":v)))+'</td>';
      }).join("")+'</tr>';
    });
    return t+'</tbody></table>';
  }
  function hsTag(s){ return s==="Deleted" ? '<span class="tag rej">Deleted</span>' : stateTag(s==="CONFIRMED"?"Confirmed":s); }
  function hsRender(){
    var box=el("hs-body"), side=el("hs-pick"); box.className="";
    HS.rows=[]; HS.cols=[];
    if(!HS.farm){ box.innerHTML='<div class="empty">Pick a '+esc(TX("top_singular","Farm").toLowerCase())+'.</div>'; side.innerHTML=""; return; }
    var farm=HS.farm;
    if(HS.view==="emp"){
      side.innerHTML='<input type="search" id="hs-q" placeholder="Find a worker by name or number…" style="min-width:260px"> <select id="hs-emp"><option value="">— pick a worker —</option></select>';
      var q=el("hs-q"), sel=el("hs-emp");
      var fill=function(){
        call({action:"hist_people", farm:farm, q:q.value||""}).then(function(d){
          sel.innerHTML='<option value="">— pick a worker ('+fmt((d.people||[]).length)+') —</option>';
          (d.people||[]).forEach(function(p){ var o=document.createElement("option"); o.value=p.employee;
            o.textContent=(p.employee_name||p.employee)+" · "+p.employee+" · "+fmt(p.days)+" days"; if(p.employee===HS.emp) o.selected=true; sel.appendChild(o); });
        });
      };
      var tm=null; q.oninput=function(){ clearTimeout(tm); tm=setTimeout(fill,300); };
      sel.onchange=function(){ HS.emp=this.value; hsEmployee(); };
      fill(); hsEmployee();
    } else if(HS.view==="act"){
      side.innerHTML='<select id="hs-task"><option value="">— pick an activity —</option></select>';
      var ts=el("hs-task");
      call({action:"hist_tasks", farm:farm}).then(function(d){
        (d.tasks||[]).forEach(function(t){ var o=document.createElement("option"); o.value=t.task;
          o.textContent=(t.subject||t.task)+" · "+fmt(t.records)+" records"; if(t.task===HS.task) o.selected=true; ts.appendChild(o); });
      });
      ts.onchange=function(){ HS.task=this.value; hsActivity(); };
      hsActivity();
    } else {
      side.innerHTML='<input type="month" id="hs-month" value="'+esc(HS.month)+'">';
      el("hs-month").onchange=function(){ HS.month=this.value; hsCalendar(); };
      hsCalendar();
    }
  }
  function hsEmployee(){
    var box=el("hs-body");
    if(!HS.emp){ box.innerHTML='<div class="empty">Pick a worker to see every day they worked on '+esc(HS.farm)+'.</div>'; return; }
    box.innerHTML='<div class="loading">Loading…</div>';
    call({action:"hist_employee", farm:HS.farm, employee:HS.emp}).then(function(d){
      if(d.error){ box.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      var rows=(d.days||[]).concat(d.deleted||[]).sort(function(a,b){ return String(b.work_date)<String(a.work_date)?-1:1; });
      var conf=0, paid=0, notc=0, del=0, days={};
      rows.forEach(function(r){
        var a=Number(r.amount)||0;
        if(r.workflow_state==="Deleted") del+=a;
        else if(r.workflow_state==="CONFIRMED"){ conf+=a; if(r.paid) paid+=a; if(Number(r.qty)>0) days[r.work_date]=1; }
        else notc+=a;
      });
      var e=d.employee||{};
      HS.name=(e.employee_name||HS.emp)+"_"+HS.farm;
      var h='<div class="ws-state"><b>'+esc(e.employee_name||HS.emp)+'</b> · '+esc(HS.emp)+' · '+esc(e.designation||"")+' · '+esc(e.employment_type||"")+
            ' · '+esc(e.status||"")+(e.custom_farm&&e.custom_farm!==HS.farm?(' · now on '+esc(e.custom_farm)):'')+'</div>'+
            '<div class="ws-counts">'+[["Days worked (confirmed)",Object.keys(days).length,"",0],["Earned, confirmed",conf,"ok",2],["Paid",paid,"ok",2],
              ["Confirmed, not yet paid",conf-paid,(conf-paid>0.5?"bad":""),2],["Not confirmed (draft / rejected / pending)",notc,(notc>0.5?"bad":""),2],["Deleted",del,"",2]]
              .map(function(c){ return '<div class="ws-c '+c[2]+'"><span>'+c[0]+'</span><b>'+fmt(c[1],c[3])+'</b></div>'; }).join("")+'</div>';
      rows.forEach(function(r){ if(r.workflow_state!=="CONFIRMED") r._cls="hs-dim"; });
      h+=hsTable([{h:"Date",k:"work_date"},{h:"Activity",f:function(r){ return r.task_name||taskName(r.task); }},{h:TX("unit_singular","Block"),k:"block_section"},
                  {h:"Qty",k:"qty",n:1,d:2},{h:"Hours",k:"hours",n:1,d:1},{h:"KES",k:"amount",n:1,d:2},
                  {h:"Status",html:1,f:function(r){ return hsTag(r.workflow_state)+(r.reason?'<div class="hint">'+esc(r.reason)+'</div>':''); },csv:function(r){ return r.workflow_state; }},
                  {h:"Paid",f:function(r){ return r.paid?("Paid "+(r.payment_ref||"")):(r.workflow_state==="CONFIRMED"?"Not yet":"—"); }},
                  {h:"Record",k:"actuals"},{h:"Team leader",f:function(r){ return String(r.team_leader||"").split("@")[0]; }}], rows);
      box.innerHTML=h;
    }).catch(function(e2){ box.innerHTML='<div class="empty">Could not load: '+esc(e2.message)+'</div>'; });
  }
  function hsActivity(){
    var box=el("hs-body");
    if(!HS.task){ box.innerHTML='<div class="empty">Pick an activity to see who did it, day by day.</div>'; return; }
    box.innerHTML='<div class="loading">Loading…</div>';
    call({action:"hist_activity", farm:HS.farm, task:HS.task}).then(function(d){
      if(d.error){ box.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      HS.name=(d.task_name||HS.task)+"_"+HS.farm;
      var rows=d.days||[]; rows.forEach(function(r){ if(r.workflow_state!=="CONFIRMED") r._cls="hs-dim"; });
      var h=hsTable([{h:"Date",k:"work_date"},{h:"Status",html:1,f:function(r){ return hsTag(r.workflow_state); },csv:function(r){ return r.workflow_state; }},
                     {h:"Workers",k:"workers",n:1},{h:"Qty",k:"qty",n:1,d:2},{h:"KES",k:"amount",n:1,d:2},{h:"Paid KES",k:"paid",n:1,d:2},
                     {h:"Team leader",f:function(r){ return String(r.leaders||"").split(",").map(function(x){ return x.split("@")[0]; }).join(", "); }},
                     {h:TX("unit_plural","Blocks"),k:"blocks"},{h:"Records",k:"records"}], rows);
      var wk=d.workers||[];
      if(wk.length){
        var keep={cols:HS.cols, rows:HS.rows};
        h+='<div class="sech" style="margin-top:16px">Who did it (confirmed work)</div>'+
           hsTable([{h:"Worker",k:"employee_name"},{h:"No.",k:"employee"},{h:"Days",k:"days",n:1},{h:"Qty",k:"qty",n:1,d:2},{h:"KES",k:"amount",n:1,d:2}], wk);
        HS.cols=keep.cols; HS.rows=keep.rows;   // export the day-by-day table
      }
      box.innerHTML=h;
    }).catch(function(e2){ box.innerHTML='<div class="empty">Could not load: '+esc(e2.message)+'</div>'; });
  }
  function hsCalendar(){
    var box=el("hs-body"); box.innerHTML='<div class="loading">Loading…</div>';
    var farm=HS.farm, month=HS.month;
    call({action:"hist_calendar", farm:farm, month:month}).then(function(d){
      if(HS.farm!==farm||HS.month!==month) return;
      if(d.error){ box.innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      HS.name="calendar_"+farm+"_"+month;
      var byDay={}; (d.days||[]).forEach(function(x){ byDay[x.date]=x; });
      HS.cols=[{h:"Date",k:"date"},{h:"Workers (confirmed)",k:"workers"},{h:"Confirmed KES",k:"confirmed_amount"},{h:"Paid KES",k:"paid"},
               {h:"Drafts",k:"drafts"},{h:"Rejected",k:"rejected"},{h:"Being approved",k:"pending"},{h:"Workers on two records",k:"dup_workers"}];
      HS.rows=d.days||[];
      // the payroll check covering each day, marked on the first day it covers this month
      var pcAt={}; (d.checks||[]).forEach(function(c){
        var f=String(c.period_from)<d.from?d.from:String(c.period_from); if(!pcAt[f]) pcAt[f]=c; });
      var first=new Date(d.from+"T00:00:00"), last=new Date(d.to+"T00:00:00");
      var startIdx=["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"].indexOf((ST.ws&&ST.ws.week_starts_on)||"Monday");
      var jsStart=(startIdx+1)%7;   // JS: Sunday=0
      var names=["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
      var h='<div class="hs-legend"><span class="hs-f d">D</span> drafts <span class="hs-f r">R</span> rejected <span class="hs-f p">P</span> being approved <span class="hs-f x">2×</span> same worker on two records</div>';
      h+='<div class="hs-cal">';
      for(var k=0;k<7;k++) h+='<div class="hs-dow">'+names[(jsStart+k)%7]+'</div>';
      var lead=(first.getDay()-jsStart+7)%7;
      for(var i=0;i<lead;i++) h+='<div class="hs-cell blank"></div>';
      for(var dt=new Date(first); dt<=last; dt.setDate(dt.getDate()+1)){
        var iso=dt.getFullYear()+"-"+String(dt.getMonth()+1).padStart(2,"0")+"-"+String(dt.getDate()).padStart(2,"0");
        var c=byDay[iso];
        var pc=pcAt[iso], pcOk=pc&&(pc.status==="Approved"||pc.status==="Sent");
        h+='<div class="hs-cell'+(c&&(c.drafts||c.rejected||c.dup_workers)?' warn':'')+'"><div class="hs-dn">'+dt.getDate()+
           (pc?'<span class="hs-so'+(pcOk?' ok':'')+'" title="Payroll check '+esc(pc.name)+' '+esc(pc.period_from)+' – '+esc(pc.period_to)+'">'+
             esc(pc.name)+' · '+esc(pcOk?pc.status:(pc.farm_status==="Approved"?"farm ✓":pc.status))+'</span>':'')+'</div>';
        if(c){
          h+='<div class="hs-w">'+fmt(c.workers)+' <span>worked</span></div><div class="hs-k">KES '+fmt(c.confirmed_amount)+'</div>';
          if(c.confirmed_amount-c.paid>0.5) h+='<div class="hs-u">unpaid '+fmt(c.confirmed_amount-c.paid)+'</div>';
          h+='<div>'+(c.drafts?'<span class="hs-f d">D'+c.drafts+'</span>':'')+(c.rejected?'<span class="hs-f r">R'+c.rejected+'</span>':'')+
             (c.pending?'<span class="hs-f p">P'+c.pending+'</span>':'')+(c.dup_workers?'<span class="hs-f x">2×'+c.dup_workers+'</span>':'')+'</div>';
        }
        h+='</div>';
      }
      box.innerHTML=h+'</div>';
    }).catch(function(e2){ box.innerHTML='<div class="empty">Could not load: '+esc(e2.message)+'</div>'; });
  }
  function hsExport(){
    if(!HS.rows.length){ toast("Nothing on screen to export"); return; }
    var q=function(v){ v=(v==null?"":String(v)); return /[",\n]/.test(v)?'"'+v.replace(/"/g,'""')+'"':v; };
    var lines=[HS.cols.map(function(c){ return q(c.h); }).join(",")];
    HS.rows.forEach(function(r){
      lines.push(HS.cols.map(function(c){ return q(c.csv?c.csv(r):(c.f?c.f(r):r[c.k])); }).join(","));
    });
    var blob=new Blob(["﻿"+lines.join("\r\n")],{type:"text/csv;charset=utf-8"});
    var a=document.createElement("a"); a.href=URL.createObjectURL(blob);
    a.download=("history_"+(HS.name||HS.farm)).replace(/[^\w.-]+/g,"_")+".csv";
    document.body.appendChild(a); a.click(); setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); },500);
  }

  // ==== MISSING WORK (2026-11-23) ==========================================
  // Task workers present (scan or attendance) with no actuals and no reason given.
  // Each day is cleared by entering the work, by putting the worker on a crew
  // first (no crew that day), or by saying why there was no work. The payroll
  // check will not let a farm approve while it still has open days.
  var MW={farm:"", from:"", to:"", data:null, view:"clear", sel:{}, seq:0};
  function openEntry(asg, day, emp){
    // Enter Actuals for that assignment, with the worker's cell for that day focused
    showTab("enter");
    var sel=el("ac-asg"); if(sel) sel.value=asg;
    var p=onAsg(asg);
    if(p && p.then) p.then(function(){
      var inp=document.querySelector('input[data-emp="'+String(emp).replace(/"/g,"")+'"][data-date="'+String(day).replace(/"/g,"")+'"]');
      if(inp){ inp.scrollIntoView({block:"center", inline:"center"}); inp.focus(); inp.classList.add("mw-hit"); }
      else toast("Opened "+asg+"; "+day+" is not open for entry on it.");
    });
  }
  // grid codes (missing_work.grid_codes): what each letter means and how it looks
  var MW_CODES={
    "M":["missing","came in, no work recorded &mdash; click to fix"],
    "W":["wait","fix waiting for approval"],
    "R":["reason","no work &mdash; reason approved"],
    "A":["absent","absent &mdash; click if they did work"],
    "X":["asked","HR asked to correct attendance"],
    "P":["pres","present"],
    "H":["half","half day"],
    "L":["leave","leave"],
    "O":["off","off day / holiday"],
    "?":["none","no record"]
  };
  var MW_TEXT={"M":"!","W":"&#8987;","R":"&#10003;","A":"A","X":"A","P":"P","H":"&frac12;","L":"L","O":"&middot;","?":"?"};
  function mwPanel(){
    var p=el("p-missing");
    if(!p){
      p=document.createElement("div"); p.className="panel"; p.id="p-missing";
      var after=el("p-acappr"); after.parentNode.insertBefore(p, after.nextSibling);
    }
    if(!el("mw-style")){
      var st=document.createElement("style"); st.id="mw-style";
      st.textContent=[
        "#p-missing .mw-views{display:flex;gap:6px;margin:4px 0 14px;border-bottom:1px solid var(--line)}",
        "#p-missing .mw-view{font:inherit;font-size:13.5px;font-weight:600;background:none;border:0;border-bottom:2px solid transparent;padding:8px 12px;cursor:pointer;color:var(--mute)}",
        "#p-missing .mw-view.on{color:var(--ink);border-bottom-color:var(--ink)}",
        "#p-missing .mw-view b{font-size:11px;margin-left:6px;padding:1px 7px;border-radius:999px;background:rgba(217,150,46,.18);color:#7a4f06}",
        "#p-missing .mw-farms{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 12px}",
        "#p-missing .mw-farm{font:inherit;font-size:13px;font-weight:600;border:1px solid var(--line);background:#fff;color:var(--ink);border-radius:999px;padding:7px 14px;cursor:pointer;display:inline-flex;gap:8px;align-items:center}",
        "#p-missing .mw-farm b{font-size:11px;min-width:22px;text-align:center;padding:2px 7px;border-radius:999px;background:rgba(185,28,28,.12);color:#a02020}",
        "#p-missing .mw-farm b.zero{background:rgba(10,122,67,.13);color:#0a6a3b}",
        "#p-missing .mw-farm.on{background:var(--ink);color:#fff;border-color:var(--ink)}",
        "#p-missing .mw-dates{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px;color:var(--mute);margin-bottom:12px}",
        "#p-missing .mw-dates input{width:auto;padding:6px 8px;font-size:13px}",
        "#p-missing .mw-dates .btn,#p-missing .mw-pn .btn,#p-missing .mw-wrow .btn,#p-missing #mw-bulk .btn,#p-missing .mw-ghead .btn{margin-top:0;padding:7px 12px}",
        "#p-missing .mw-sum{background:#fff;border:1px solid var(--line);border-radius:16px;padding:16px 20px;margin-bottom:14px;box-shadow:var(--sh)}",
        "#p-missing .mw-sum h3{display:flex;align-items:baseline;gap:10px;margin:0;font-size:16px;font-weight:600}",
        "#p-missing .mw-sum .big{font-size:32px;font-weight:700;line-height:1}",
        "#p-missing .mw-sum p{margin:6px 0 0;color:var(--mute);font-size:13px;line-height:1.5;max-width:75ch}",
        "#p-missing .mw-sum .wait{margin-top:10px;padding:9px 12px;border-radius:10px;background:rgba(217,150,46,.13);color:#7a4f06;font-size:13px}",
        "#p-missing .mw-leg{display:flex;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--mute);margin:4px 0 10px;align-items:center}",
        "#p-missing .mw-leg i{font-style:normal;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:5px;margin-right:4px;font-weight:700;font-size:11px}",
        "#p-missing .mw-scroll{overflow:auto;max-height:620px;border:1px solid var(--line);border-radius:12px;background:#fff}",
        "#p-missing table.mw-grid{border-collapse:separate;border-spacing:0;width:max-content;min-width:100%}",
        "#p-missing table.mw-grid th,#p-missing table.mw-grid td{padding:2px;text-align:center;font-size:11px;border-bottom:1px solid var(--line)}",
        "#p-missing table.mw-grid thead th{position:sticky;top:0;background:var(--wash);z-index:3;font-weight:600;color:var(--mute);min-width:30px}",
        "#p-missing table.mw-grid th.nm,#p-missing table.mw-grid td.nm{position:sticky;left:0;background:#fff;z-index:2;text-align:left;min-width:190px;max-width:230px;padding:5px 10px;border-right:1px solid var(--line)}",
        "#p-missing table.mw-grid thead th.nm{z-index:4;background:var(--wash)}",
        "#p-missing table.mw-grid td.nm b{font-size:12.5px;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
        "#p-missing table.mw-grid td.nm small{font-size:10.5px;color:var(--mute)}",
        "#p-missing table.mw-grid th.wk{border-left:2px solid var(--line)}",
        "#p-missing .mw-c{display:inline-flex;align-items:center;justify-content:center;width:26px;height:24px;border-radius:5px;font-weight:700;font-size:11px;border:0;font-family:inherit;padding:0}",
        "#p-missing button.mw-c{cursor:pointer}",
        "#p-missing .mw-c.wk{text-decoration:underline;text-underline-offset:2px}",
        "#p-missing .c-missing{background:#fff;color:#b91c1c;box-shadow:inset 0 0 0 2px #dc2626}",
        "#p-missing .c-wait{background:#fef3c7;color:#92400e}",
        "#p-missing .c-reason{background:#e5e7eb;color:#374151}",
        "#p-missing .c-absent{background:#fee2e2;color:#991b1b}",
        "#p-missing .c-asked{background:#fff7ed;color:#9a3412;box-shadow:inset 0 0 0 2px #fdba74;outline:1px dashed #f59e0b}",
        "#p-missing .c-pres{background:#dcfce7;color:#166534}",
        "#p-missing .c-half{background:#ecfccb;color:#3f6212}",
        "#p-missing .c-leave{background:#dbeafe;color:#1e40af}",
        "#p-missing .c-off{background:#f1f5f9;color:#94a3b8}",
        "#p-missing .c-none{background:#fafaf9;color:#a8a29e}",
        "#p-missing .mw-c.sel{outline:3px solid #2563eb;outline-offset:1px}",
        "#p-missing .mw-c.cur{outline:3px solid var(--ink);outline-offset:1px}",
        "#p-missing .mw-tools{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:0 0 8px;font-size:12.5px}",
        "#p-missing .mw-pn{position:fixed;top:0;right:0;bottom:0;width:min(420px,100vw);background:#fff;box-shadow:-20px 0 40px -20px rgba(0,0,0,.25);z-index:1000;padding:20px;overflow:auto}",
        "#p-missing .mw-pn[hidden]{display:none}",
        "#p-missing .mw-pn h3{margin:0 0 2px;font-size:17px}",
        "#p-missing .mw-pn .sub{color:var(--mute);font-size:12.5px;margin-bottom:14px}",
        "#p-missing .mw-pn section{border-top:1px solid var(--line);padding:14px 0}",
        "#p-missing .mw-pn h4{margin:0 0 8px;font-size:13.5px}",
        "#p-missing .mw-pn .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px}",
        "#p-missing .mw-pn input,#p-missing .mw-pn select{width:auto;font-size:13px;padding:7px 9px}",
        "#p-missing .mw-pn .x{position:absolute;top:14px;right:14px;background:none;border:0;font-size:22px;cursor:pointer;color:var(--mute)}",
        "#p-missing .mw-msg{font-size:12.5px;padding:8px 10px;border-radius:8px;margin-top:8px}",
        "#p-missing .mw-msg.bad{background:rgba(185,28,28,.09);color:#991b1b}",
        "#p-missing .mw-msg.ok{background:rgba(10,122,67,.1);color:#0a6a3b}",
        "#p-missing .mw-msg.info{background:var(--wash);color:var(--ink)}",
        "#p-missing .mw-chip{font:inherit;font-size:12px;border:1px solid var(--line);background:#fff;border-radius:999px;padding:5px 11px;cursor:pointer}",
        "#p-missing .mw-chip.on{background:var(--ink);color:#fff;border-color:var(--ink)}",
        "#p-missing .btn.good{background:#0a7a43;color:#fff;border-color:#0a7a43}",
        "#p-missing .mw-scan{font-size:11.5px;padding:3px 9px;border-radius:999px;background:rgba(10,122,67,.11);color:#0a6a3b;white-space:nowrap}",
        "#p-missing #mw-bulk{position:sticky;bottom:12px;z-index:5;margin-top:12px;background:var(--ink);color:#fff;border-radius:14px;padding:12px 16px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;box-shadow:var(--shm)}",
        "#p-missing #mw-bulk[hidden]{display:none}",
        "#p-missing #mw-bulk .mw-chip{background:transparent;color:#fff;border-color:rgba(255,255,255,.35)}",
        "#p-missing #mw-bulk .mw-chip.on{background:#fff;color:var(--ink)}",
        "#p-missing #mw-bulk input{width:200px;font-size:13px;padding:6px 8px}",
        "#p-missing .mw-group{background:#fff;border:1px solid var(--line);border-radius:14px;margin-bottom:12px;overflow:hidden}",
        "#p-missing .mw-ghead{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 16px;background:var(--wash)}",
        "#p-missing .mw-ghead h4{margin:0;font-size:14px}",
        "#p-missing .mw-ghead .turn{font-size:11px;padding:2px 8px;border-radius:999px;background:#0a7a43;color:#fff;margin-left:8px}",
        "#p-missing .mw-wrow{display:grid;grid-template-columns:22px minmax(150px,1.4fr) minmax(120px,1fr) minmax(110px,auto) auto;gap:10px;align-items:center;padding:10px 16px;border-top:1px solid var(--line);font-size:13px}",
        "#p-missing .mw-wrow small{display:block;color:var(--mute);font-size:11.5px}",
        "#p-missing .mw-wrow .acts{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}",
        "#p-missing .mw-wrow .back{grid-column:2/-1;display:flex;gap:6px;flex-wrap:wrap}",
        "#p-missing .mw-wrow .back[hidden]{display:none}",
        "#p-missing .mw-wrow .back input{flex:1;min-width:200px;font-size:13px;padding:6px 8px}",
        "#p-missing .mw-clear{text-align:center;padding:36px 20px;background:#fff;border:1px solid var(--line);border-radius:16px}",
        "#p-missing input[type=checkbox]{width:16px;height:16px;margin:0}",
        "#p-missing .btn:focus-visible,#p-missing .mw-chip:focus-visible,#p-missing .mw-farm:focus-visible,#p-missing .mw-view:focus-visible,#p-missing button.mw-c:focus-visible{outline:2px solid var(--blue);outline-offset:2px}",
        "@media(max-width:720px){#p-missing .mw-wrow{grid-template-columns:22px 1fr}#p-missing .mw-wrow .acts{grid-column:2;justify-content:flex-start}#p-missing table.mw-grid th.nm,#p-missing table.mw-grid td.nm{min-width:120px;max-width:140px}}"
      ].join("\n");
      document.head.appendChild(st);
    }
    return p;
  }
  // "Tue 21 Oct" from an ISO date
  function mwDay(iso){ return dowShort(iso)+" "+dnum(iso)+" "+monLabel(iso); }
  function mwStage(s){ return {"Pending Farm Manager":"farm manager","Pending HR Head":"HR","Pending HR":"HR","Pending GM":"GM"}[s]||s; }
  function loadMissing(){
    var p=mwPanel();
    if(!el("mw-body")){
      p.innerHTML='<div class="mw-views" role="tablist"><button type="button" class="mw-view on" data-mw-view="clear" role="tab">To clear</button>'+
        '<button type="button" class="mw-view" data-mw-view="wait" role="tab">Waiting for approval<b id="mw-turn" hidden></b></button></div>'+
        '<div class="mw-farms" id="mw-farms"></div>'+
        '<div class="mw-dates" id="mw-dates">Showing <input type="date" id="mw-from" aria-label="From"> to <input type="date" id="mw-to" aria-label="To"> <button type="button" class="btn" id="mw-apply">Show</button></div>'+
        '<div id="mw-body"><div class="empty">Loading&hellip;</div></div>'+
        '<aside class="mw-pn" id="mw-pn" hidden aria-label="Fix this day"></aside>';
      el("mw-apply").onclick=function(){ MW.from=el("mw-from").value; MW.to=el("mw-to").value; loadMissing(); };
      p.querySelectorAll("[data-mw-view]").forEach(function(b){ b.onclick=function(){
        MW.view=b.getAttribute("data-mw-view");
        p.querySelectorAll("[data-mw-view]").forEach(function(x){ x.classList.toggle("on", x===b); });
        loadMissing(); }; });
    }
    el("mw-pn").hidden=true;
    el("mw-dates").style.display=MW.view==="wait"?"none":"";
    el("mw-body").innerHTML='<div class="empty">Loading&hellip;</div>';
    // only the latest load may draw: a slow grid answer must not land on the Waiting tab
    var seq=++MW.seq;
    if(MW.view==="wait"){ loadWaiting(seq); return; }
    call({action:"mw_grid", farm:MW.farm, from_date:MW.from, to_date:MW.to}, "wm_missing_work").then(function(d){
      if(seq!==MW.seq) return;
      if(d.error){ el("mw-body").innerHTML='<div class="empty">'+esc(d.error)+'</div>'; return; }
      MW.data=d; MW.farm=d.farm||""; MW.from=d.from_date||MW.from; MW.to=d.to_date||MW.to; MW.sel={};
      el("mw-from").value=MW.from; el("mw-to").value=MW.to;
      mwFarmButtons(d.farms, d.farm_counts);
      renderMissing(d);
      mwTurnCount();
    }).catch(function(e){ el("mw-body").innerHTML='<div class="empty">Could not load: '+esc(e&&e.message||e)+'</div>'; });
  }
  function mwFarmButtons(farms, fc){
    fc=fc||{};
    el("mw-farms").innerHTML=(farms||[]).map(function(f){
      var n=fc[f]||0;
      return '<button type="button" class="mw-farm'+(f===MW.farm?' on':'')+'" data-mw-farm="'+esc(f)+'" aria-pressed="'+(f===MW.farm)+'" title="'+(MW.view==="wait"?'waiting for approval':'days to clear')+'">'+esc(f)+' <b class="'+(n?'':'zero')+'">'+fmt(n)+'</b></button>';
    }).join("");
    el("mw-farms").querySelectorAll("[data-mw-farm]").forEach(function(b){ b.onclick=function(){ MW.farm=b.getAttribute("data-mw-farm"); loadMissing(); }; });
  }
  function mwTurnCount(){
    call({action:"mw_waiting", farm:""}, "wm_missing_work").then(function(w){
      var b=el("mw-turn"); if(!b) return; var n=(w&&w.your_turn)||0; b.hidden=!n; b.textContent=n;
    }).catch(function(){});
  }
  function renderMissing(d){
    var ws=d.workers||[], days=d.days||[], open=0, wait=0;
    ws.forEach(function(w){ open+=w.open; wait+=w.waiting; });
    var lvl=TX("top_singular","Farm").toLowerCase();
    if(!(d.farms||[]).length){ el("mw-body").innerHTML='<div class="empty">You do not record work on any '+esc(lvl)+'.</div>'; return; }
    var period=mwDay(MW.from)+' to '+mwDay(MW.to);
    var h='';
    if(!open){
      h+='<div class="mw-clear"><div style="font-size:28px;color:#0a7a43">&#10003;</div><h3 style="margin:4px 0">Nothing to clear on '+esc(MW.farm)+'</h3>'+
        '<p style="color:var(--mute);margin:0">Everyone who came in from '+esc(period)+' has work recorded or a reason why not'+(wait?' ('+fmt(wait)+' still waiting for approval)':'')+'.</p></div>';
    } else {
      h+='<div class="mw-sum"><h3><span class="big">'+fmt(open)+'</span>to clear on '+esc(MW.farm)+'</h3>'+
        '<p>Days between '+esc(period)+' when a task worker came in but has no work recorded. Click a red box to enter their work or say why there was none. Every fix then goes to the farm manager, HR and the GM.</p>'+
        (wait?'<p>'+fmt(wait)+' more '+(wait===1?'is':'are')+' waiting for approval.</p>':'')+
        (d.open_check?'<div class="wait">Payroll check '+esc(d.open_check.name)+' ('+esc(mwDay(d.open_check.period_from))+' to '+esc(mwDay(d.open_check.period_to))+') can&rsquo;t be approved for '+esc(MW.farm)+' until these are cleared and approved.</div>':'')+
        '</div>';
    }
    h+='<div class="mw-leg">'+Object.keys(MW_CODES).map(function(k){ return '<span><i class="c-'+MW_CODES[k][0]+'">'+MW_TEXT[k]+'</i>'+MW_CODES[k][1]+'</span>'; }).join("")+
      '<span><i class="c-pres" style="text-decoration:underline">P</i>underlined = work recorded</span></div>';
    h+='<div class="mw-tools"><label><input type="checkbox" id="mw-tickmode"> Tick several red boxes to give them the same reason</label></div>';
    h+='<div class="mw-scroll"><table class="mw-grid"><thead><tr><th class="nm">Worker ('+fmt(ws.length)+')</th>'+
      days.map(function(x){ var dt=new Date(x+"T00:00:00"), mon=dt.getDay()===1;
        return '<th'+(mon?' class="wk"':'')+' title="'+esc(mwDay(x))+'">'+dnum(x)+'<div style="font-size:9px;font-weight:400">'+"SMTWTFS".charAt(dt.getDay())+'</div></th>'; }).join("")+
      '</tr></thead><tbody>';
    ws.forEach(function(w){
      h+='<tr><td class="nm" title="'+esc(w.name)+'"><b>'+esc(w.name)+'</b><small>'+esc(w.emp)+(w.open?' &middot; <span style="color:#b91c1c">'+fmt(w.open)+' to clear</span>':'')+'</small></td>';
      for(var i=0;i<days.length;i++){
        var c=w.cells.charAt(i), up=c.toUpperCase(), meta=MW_CODES[up]||MW_CODES["?"], worked=(c!==up);
        var mon=new Date(days[i]+"T00:00:00").getDay()===1;
        var click=(up==="M"||up==="W"||up==="R"||up==="A"||up==="X");
        var tip=esc(w.name)+' &middot; '+esc(mwDay(days[i]))+': '+meta[1].replace(/&mdash;/g,"-")+(worked?' (work recorded)':'');
        h+='<td'+(mon?' class="wk"':'')+'>'+(click?'<button type="button" class="mw-c c-'+meta[0]+(worked?' wk':'')+'" data-mw-cell="'+esc(w.emp+"|"+days[i])+'" data-mw-code="'+up+'" title="'+tip+'" aria-label="'+tip+'">'+MW_TEXT[up]+'</button>'
          :'<span class="mw-c c-'+meta[0]+(worked?' wk':'')+'" title="'+tip+'">'+MW_TEXT[up]+'</span>')+'</td>';
      }
      h+='</tr>';
    });
    h+='</tbody></table></div>';
    h+='<div id="mw-bulk" hidden><b id="mw-bulk-n"></b> Why was there no work? '+(d.reasons||[]).map(function(x){ return '<button type="button" class="mw-chip" data-mw-bulkreason="'+esc(x)+'">'+esc(x)+'</button>'; }).join("")+
       ' <input id="mw-bulk-note" placeholder="What happened?" hidden> <button type="button" class="btn" id="mw-bulk-go">Send for approval</button> <button type="button" class="btn" id="mw-bulk-clear" style="background:transparent;color:#fff">Untick all</button></div>';
    el("mw-body").innerHTML=h;
    var box=el("mw-body");
    box.querySelectorAll("[data-mw-cell]").forEach(function(b){ b.onclick=function(){
      var key=b.getAttribute("data-mw-cell"), code=b.getAttribute("data-mw-code");
      if(el("mw-tickmode").checked && code==="M"){ if(MW.sel[key]) delete MW.sel[key]; else MW.sel[key]=1; b.classList.toggle("sel", !!MW.sel[key]); mwSyncBulk(); return; }
      mwOpen(key, code);
    }; });
    el("mw-tickmode").onchange=function(){ if(!this.checked){ MW.sel={}; box.querySelectorAll(".mw-c.sel").forEach(function(x){ x.classList.remove("sel"); }); mwSyncBulk(); } };
    var bar=el("mw-bulk");
    bar.querySelectorAll("[data-mw-bulkreason]").forEach(function(b){ b.onclick=function(){
      bar.querySelectorAll("[data-mw-bulkreason]").forEach(function(x){ x.classList.toggle("on", x===b); });
      el("mw-bulk-note").hidden=b.getAttribute("data-mw-bulkreason")!=="Other"; }; });
    el("mw-bulk-go").onclick=function(){
      var on=bar.querySelector("[data-mw-bulkreason].on");
      mwExcuse(Object.keys(MW.sel), on?on.getAttribute("data-mw-bulkreason"):"", (el("mw-bulk-note").value||"").trim(), this, function(){ loadMissing(); });
    };
    el("mw-bulk-clear").onclick=function(){ el("mw-tickmode").checked=false; el("mw-tickmode").onchange(); };
  }
  function mwSyncBulk(){ var n=Object.keys(MW.sel).length, bar=el("mw-bulk"); if(!bar) return; bar.hidden=!n; el("mw-bulk-n").textContent=n+" ticked."; }
  function mwExcuse(keys, reason, note, btn, done, msgEl){
    function say(t){ if(msgEl){ msgEl.className="mw-msg bad"; msgEl.textContent=t; msgEl.hidden=false; } else toast(t); }
    if(!keys.length){ say("Tick the red boxes first"); return; }
    if(!reason){ say("Pick why there was no work"); return; }
    if(reason==="Other" && !note){ say("Say what happened when the reason is Other"); return; }
    if(btn) btn.disabled=true;
    var rows=keys.map(function(k){ var p=k.split("|"); return {employee:p[0], day:p[1]}; });
    call({action:"mw_excuse", rows:JSON.stringify(rows), reason:reason, note:note}, "wm_missing_work").then(function(x){
      if(x.error){ say(x.error); if(btn) btn.disabled=false; return; }
      toast("Sent for approval: "+fmt(x.excused)+" day"+(x.excused===1?"":"s")); done();
    }).catch(function(e){ say(e&&e.message?e.message:"Could not send"); if(btn) btn.disabled=false; });
  }
  // the side panel for one worker-day
  function mwOpen(key, code){
    var d=MW.data||{}, det=(d.details||{})[key]||{}, p=key.split("|"), emp=p[0], day=p[1];
    var w=(d.workers||[]).filter(function(x){ return x.emp===emp; })[0]||{name:emp};
    var c=(det.crews||[])[0];
    var h='<button type="button" class="x" id="mw-pn-x" aria-label="Close">&times;</button>'+
      '<h3>'+esc(w.name)+'</h3><div class="sub">'+esc(emp)+' &middot; '+esc(mwDay(day))+(det.scan?' &middot; <span class="mw-scan">In '+esc(det.scan[0])+' &middot; out '+esc(det.scan[1])+'</span>':'')+'</div>';
    if(code==="A"||code==="X"){
      h+='<section><h4>Marked absent</h4>'+(code==="X"
        ?'<div class="mw-msg info">HR has been asked to correct this day. Once they change it to Present, it turns red here and you can enter the work.</div>'
        :(d.can_ask_hr?'<p style="font-size:13px;margin:0 0 10px">If they did come to work, HR has to correct the attendance before the work can be recorded.</p><button type="button" class="btn good" id="mw-ask">They did work &mdash; ask HR to correct it</button><div class="mw-msg" id="mw-pn-msg" hidden></div>':'<div class="mw-msg info">Only someone who records work on this '+esc(TX("top_singular","Farm").toLowerCase())+' can ask HR.</div>'))+'</section>';
    } else if(code==="W"){
      h+='<section><h4>Waiting for approval</h4><div class="mw-msg info">'+(det.fix?'Work was sent for approval and is with the '+esc(mwStage(det.fix))+'.':
        (det.excuse?'No work: '+esc(det.excuse.reason)+(det.excuse.note?' &mdash; '+esc(det.excuse.note):'')+'. With the '+esc(mwStage(det.excuse.status))+'.':''))+'</div>'+
        '<button type="button" class="btn" id="mw-to-wait" style="margin-top:10px">Open Waiting for approval</button></section>';
    } else if(code==="R"){
      h+='<section><h4>No work &mdash; approved</h4><div class="mw-msg ok">'+esc((det.excuse||{}).reason||"")+((det.excuse||{}).note?' &mdash; '+esc(det.excuse.note):'')+'</div></section>';
    } else {
      if(det.sent_back||((det.excuse||{}).status==="Sent back")){
        var sb=det.sent_back||{by:det.excuse.sent_back_by, reason:det.excuse.sent_back_reason};
        h+='<div class="mw-msg bad">Sent back by '+esc(sb.by||"")+': '+esc(sb.reason||"")+'</div>';
      }
      if(c){
        h+='<section><h4>Enter the work they did</h4><div class="sub" style="margin:0 0 8px">'+esc(taskName(c.task_name))+' &middot; '+esc(c.block||"")+' &middot; '+esc(c.assignment)+'</div>'+
          // who supervised this activity, so the clerk knows who to ask (2026-11-30)
          (c.tl_name?'<div class="mw-tl" style="font-size:13px;margin:0 0 10px;padding:8px 10px;border-left:3px solid var(--accent,#0a7a43);background:var(--wash,#f6f6f3)">Supervised by <b>'+esc(c.tl_name)+'</b>'+
            (c.tl_phone?' &middot; <a href="tel:'+esc(String(c.tl_phone).replace(/[^0-9+]/g,""))+'">'+esc(c.tl_phone)+'</a>':'')+
            '<div style="font-size:12px;color:#666">Ask them what this worker did that day.</div></div>'
            :'<div class="mw-tl" style="font-size:13px;margin:0 0 10px;color:#a06000">No team leader set on this plan.</div>')+
          '<div class="row"><input type="number" min="0" step="any" id="mw-qty" style="width:110px" aria-label="Quantity"> '+esc(c.uom||"")+
          ' <button type="button" class="btn good" id="mw-send" data-asg="'+esc(c.assignment)+'">Send for approval</button></div><div class="mw-msg" id="mw-pn-msg" hidden></div></section>';
      } else {
        var opts=(d.assignments||[]).filter(function(a){ return String(a.from_date)<=day && String(a.to_date)>=day; });
        var back=Number(d.backdate_days||7), oldest=new Date(Date.now()-back*86400000).toISOString().slice(0,10), needLate=day<oldest, late=(d.late_farms||[]).indexOf(MW.farm)>=0 && d.open_check;
        h+='<section><h4>Not on any crew that day</h4>'+(opts.length
          ?'<p style="font-size:13px;margin:0 0 8px">Put them on a crew for '+esc(mwDay(day))+', then enter the work.</p><div class="row"><select id="mw-asg" style="max-width:100%">'+opts.map(function(a){ return '<option value="'+esc(a.name)+'" data-uom="'+esc(a.uom||"")+'">'+esc(taskName(a.task_name))+' &middot; '+esc(a.block||"")+' ('+esc(a.name)+')</option>'; }).join("")+'</select></div>'+
            (needLate?(late?'<div class="row" style="margin-top:8px"><input id="mw-why" placeholder="Why weren&rsquo;t they on a crew?" style="flex:1"></div>':'<div class="mw-msg info">This day is more than '+fmt(back)+' days ago, so only this '+esc(TX("top_singular","Farm").toLowerCase())+'&rsquo;s manager (while the payroll check is open) or the GM can add them.</div>'):'')+
            ((!needLate||late)?'<div class="row" style="margin-top:8px"><button type="button" class="btn solid" id="mw-add">Add to this crew</button></div>':'')
          :'<div class="mw-msg info">No crew on '+esc(MW.farm)+' can take '+esc(mwDay(day))+'. Raise an assignment in the Assigner to record their work, or say why there was none.</div>')+
          '<div class="mw-msg" id="mw-pn-msg" hidden></div></section>';
      }
      h+='<section><h4>Or: there was no work for them</h4><div class="row">'+(d.reasons||[]).map(function(x){ return '<button type="button" class="mw-chip" data-mw-reason="'+esc(x)+'">'+esc(x)+'</button>'; }).join("")+'</div>'+
        '<div class="row" style="margin-top:8px"><input id="mw-note" placeholder="What happened?" hidden style="flex:1"></div>'+
        '<div class="row" style="margin-top:8px"><button type="button" class="btn" id="mw-no">Send reason for approval</button></div><div class="mw-msg" id="mw-no-msg" hidden></div></section>';
    }
    var pn=el("mw-pn"); pn.innerHTML=h; pn.hidden=false;
    document.querySelectorAll("#p-missing .mw-c.cur").forEach(function(x){ x.classList.remove("cur"); });
    var cur=document.querySelector('#p-missing [data-mw-cell="'+key.replace(/"/g,"")+'"]'); if(cur) cur.classList.add("cur");
    var first=pn.querySelector("#mw-qty, #mw-asg, #mw-ask, .mw-chip, #mw-pn-x"); if(first) first.focus();
    el("mw-pn-x").onclick=function(){ pn.hidden=true; };
    document.onkeydown=function(ev){ if(ev.key==="Escape" && !pn.hidden) pn.hidden=true; };
    function msg(t, kind){ var m=el("mw-pn-msg"); m.className="mw-msg "+(kind||"bad"); m.textContent=t; m.hidden=false; }
    if(el("mw-to-wait")) el("mw-to-wait").onclick=function(){ MW.view="wait"; document.querySelectorAll("#p-missing [data-mw-view]").forEach(function(x){ x.classList.toggle("on", x.getAttribute("data-mw-view")==="wait"); }); loadMissing(); };
    if(el("mw-ask")) el("mw-ask").onclick=function(){
      var b=this; b.disabled=true;
      call({action:"mw_ask_hr", employee:emp, day:day}, "wm_missing_work").then(function(x){
        if(x.error){ msg(x.error); b.disabled=false; return; }
        toast("HR asked to correct "+mwDay(day)); loadMissing();
      }).catch(function(e){ msg(e&&e.message?e.message:"Could not send"); b.disabled=false; });
    };
    function sendQty(asg, why){
      var q=parseFloat(el("mw-qty").value);
      if(!(q>0)){ msg("Type how much they did"); el("mw-qty").focus(); return; }
      el("mw-send").disabled=true;
      call({action:"act_submit", assignment:asg, rows:emp+"~"+day+"~"+q, missing_fix:1, submit_now:1, qty_reason:why||undefined}).then(function(x){
        if(x.error){ msg(x.error); el("mw-send").disabled=false; return; }
        if(x.needs_qty_reason){
          msg("Unusually high: "+(x.qty_flagged||[]).join("; ")+". Correct it above, or say why it is right:");
          var m=el("mw-pn-msg"), r=document.createElement("div"); r.className="row"; r.style.marginTop="8px";
          r.innerHTML='<input id="mw-qr" style="flex:1" placeholder="Why so much?"><button type="button" class="btn" id="mw-qr-go">Send with this reason</button>';
          m.appendChild(r); el("mw-send").disabled=false;
          el("mw-qr-go").onclick=function(){ var v=(el("mw-qr").value||"").trim(); if(!v){ el("mw-qr").focus(); return; } this.disabled=true; sendQty(asg, v); };
          return; }
        if(x.needs_presence||x.needs_att_override){ msg("This day needs its attendance confirmed first. Open it in Enter Actuals."); el("mw-send").disabled=false; return; }
        toast("Sent for approval: "+w.name+", "+mwDay(day)); loadMissing();
      }).catch(function(e){ msg(e&&e.message?e.message:"Could not send"); if(el("mw-send")) el("mw-send").disabled=false; });
    }
    if(el("mw-send")) el("mw-send").onclick=function(){ sendQty(this.getAttribute("data-asg")); };
    if(el("mw-qty")) el("mw-qty").onkeydown=function(ev){ if(ev.key==="Enter") el("mw-send").click(); };
    if(el("mw-add")) el("mw-add").onclick=function(){
      var b=this, asg=el("mw-asg").value, why=el("mw-why"), reason="";
      if(why){ reason=(why.value||"").trim(); if(!reason){ msg("Say why they weren't on a crew"); why.focus(); return; } }
      b.disabled=true;
      call({action:"a_add_crew", assignment:asg, employees:emp, start_date:day, until:day,
            for_check:why?d.open_check.name:undefined, backdate_reason:why?reason:undefined}, "wm_assigner").then(function(x){
        if(x.error){ msg(x.error); b.disabled=false; return; }
        var o=el("mw-asg").selectedOptions[0];
        var sec=b.closest("section");
        sec.innerHTML='<h4>Enter the work they did</h4><div class="mw-msg ok">Added to '+esc(asg)+' for '+esc(mwDay(day))+'.</div>'+
          '<div class="row" style="margin-top:8px"><input type="number" min="0" step="any" id="mw-qty" style="width:110px" aria-label="Quantity"> '+esc(o?o.getAttribute("data-uom"):"")+
          ' <button type="button" class="btn good" id="mw-send">Send for approval</button></div><div class="mw-msg" id="mw-pn-msg" hidden></div>';
        el("mw-send").onclick=function(){ sendQty(asg); };
        el("mw-qty").onkeydown=function(ev){ if(ev.key==="Enter") el("mw-send").click(); };
        el("mw-qty").focus();
      }).catch(function(e){ msg(e&&e.message?e.message:"Could not add"); b.disabled=false; });
    };
    pn.querySelectorAll("[data-mw-reason]").forEach(function(b){ b.onclick=function(){
      pn.querySelectorAll("[data-mw-reason]").forEach(function(x){ x.classList.toggle("on", x===b); });
      el("mw-note").hidden=b.getAttribute("data-mw-reason")!=="Other"; if(!el("mw-note").hidden) el("mw-note").focus(); }; });
    if(el("mw-no")) el("mw-no").onclick=function(){
      var on=pn.querySelector("[data-mw-reason].on");
      mwExcuse([key], on?on.getAttribute("data-mw-reason"):"", (el("mw-note").value||"").trim(), this, function(){ loadMissing(); }, el("mw-no-msg"));
    };
  }
  // Waiting for approval: every missing-day fix not yet final, step by step
  function loadWaiting(seq){
    if(seq===undefined) seq=++MW.seq;
    call({action:"mw_waiting", farm:MW.farm}, "wm_missing_work").then(function(w){
      if(seq!==MW.seq) return;
      if(w.error){ el("mw-body").innerHTML='<div class="empty">'+esc(w.error)+'</div>'; return; }
      var b=el("mw-turn"); if(b){ b.hidden=!w.your_turn; b.textContent=w.your_turn||""; }
      mwFarmButtons(w.farms||(MW.data&&MW.data.farms)||[], w.farm_counts||{});
      var h='';
      if(!(w.work||[]).length && !(w.reasons||[]).length){
        el("mw-body").innerHTML='<div class="mw-clear"><h3 style="margin:0 0 4px">Nothing waiting for approval on '+esc(MW.farm||"your farms")+'</h3><p style="color:var(--mute);margin:0">Fixes sent from To clear appear here until the farm manager, HR and the GM have approved them.</p></div>';
        return;
      }
      function groups(items, kind){
        var order=["Pending Farm Manager","Pending HR Head","Pending HR","Pending GM","Draft"], by={};
        items.forEach(function(x){ (by[x.stage]=by[x.stage]||[]).push(x); });
        var keys=Object.keys(by).sort(function(a,b){
          var ta=by[a].some(function(x){ return x.can_act; }), tb=by[b].some(function(x){ return x.can_act; });
          return (tb-ta) || (order.indexOf(a)-order.indexOf(b)); });
        return keys.map(function(st){
          var rows=by[st], mine=rows.filter(function(x){ return x.can_act; }).length;
          var gh='<div class="mw-group" data-mw-kind="'+kind+'" data-mw-stage="'+esc(st)+'"><div class="mw-ghead"><h4>With the '+esc(mwStage(st))+' ('+fmt(rows.length)+')'+(mine?'<span class="turn">Your turn</span>':'')+'</h4>'+
            (mine?'<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><label style="font-size:12px"><input type="checkbox" data-mw-all> tick all</label>'+
              (kind==="work"&&st==="Pending Farm Manager"?'<span style="font-size:12px">Quality:</span><button type="button" class="mw-chip" data-mw-q="1">Good</button><button type="button" class="mw-chip" data-mw-q="2">Fair</button><button type="button" class="mw-chip" data-mw-q="3">Rework</button>':'')+
              '<button type="button" class="btn good" data-mw-approveall>Approve ticked</button></div>':'')+'</div>';
          rows.forEach(function(x){
            gh+='<div class="mw-wrow"><span>'+(x.can_act?'<input type="checkbox" data-mw-tick="'+esc(x.name)+'" aria-label="Tick '+esc(x.employee_name||x.employee)+'">':'')+'</span>'+
              '<div><b>'+esc(x.employee_name||x.employee)+'</b><small>'+esc(x.employee)+' &middot; '+esc(mwDay(x.day))+' &middot; '+esc(x.farm)+'</small></div>'+
              (kind==="work"?'<div>'+esc(taskName(x.task_name))+'<small>'+fmt(x.qty,2)+' '+esc(x.uom||"")+' &middot; KES '+fmt(x.amount,2)+'</small></div><div><small>entered by</small>'+esc(x.entered_by||"")+'</div>'
                :'<div>No work: '+esc(x.reason)+(x.note?'<small>'+esc(x.note)+'</small>':'')+'</div><div><small>marked by</small>'+esc(x.marked_by||"")+'</div>')+
              '<div class="acts">'+(x.can_act?'<button type="button" class="btn good" data-mw-ok="'+esc(x.name)+'">Approve</button><button type="button" class="btn" data-mw-backopen="'+esc(x.name)+'">Send back</button>':'<span style="font-size:12px;color:var(--mute)">with the '+esc(mwStage(x.stage))+'</span>')+'</div>'+
              (x.can_act?'<div class="back" data-mw-backrow="'+esc(x.name)+'" hidden><input data-mw-backwhy="'+esc(x.name)+'" placeholder="Why is it being sent back?"><button type="button" class="btn" data-mw-back="'+esc(x.name)+'">Send back</button></div>':'')+
              '</div>';
          });
          return gh+'</div>';
        }).join("");
      }
      if((w.work||[]).length) h+='<h3 style="margin:6px 0 10px;font-size:15px">Work entered for a missing day</h3>'+groups(w.work,"work");
      if((w.reasons||[]).length) h+='<h3 style="margin:16px 0 10px;font-size:15px">No work given</h3>'+groups(w.reasons,"reason");
      el("mw-body").innerHTML=h;
      mwWireWaiting(w);
    }).catch(function(e){ el("mw-body").innerHTML='<div class="empty">Could not load: '+esc(e&&e.message||e)+'</div>'; });
  }
  function mwWireWaiting(w){
    var box=el("mw-body"), all={};
    (w.work||[]).forEach(function(x){ all["work|"+x.name]=x; }); (w.reasons||[]).forEach(function(x){ all["reason|"+x.name]=x; });
    function kindOf(el2){ return el2.closest("[data-mw-kind]").getAttribute("data-mw-kind"); }
    function approveWork(names, quality, btn){
      // one record at a time, through the Actuals approvals and their rules
      var i=0, done=0;
      function next(){
        if(i>=names.length){ toast("Approved "+fmt(done)); loadWaiting(); return; }
        var x=all["work|"+names[i++]];
        var act={"Pending Farm Manager":"act_fm_approve","Pending HR Head":"act_hr_approve","Pending GM":"act_gm_approve"}[x.stage];
        var args={action:act, name:x.name};
        if(act==="act_fm_approve"){ if(!quality){ toast("Pick the quality first: Good, Fair or Rework"); if(btn) btn.disabled=false; return; } args.quality_score=quality; if(quality==="3") args.quality_note="Rework (Missing work)"; }
        call(args).then(function(r){ if(r.error){ toast(x.employee_name+": "+r.error); if(btn) btn.disabled=false; loadWaiting(); return; } done++; next(); })
          .catch(function(e){ toast(x.employee_name+": "+(e&&e.message?e.message:"could not approve")); loadWaiting(); });
      }
      if(btn) btn.disabled=true; next();
    }
    function approveReasons(names, btn){
      if(btn) btn.disabled=true;
      call({action:"mw_approve", names:JSON.stringify(names)}, "wm_missing_work").then(function(r){
        if(r.error){ toast(r.error); if(btn) btn.disabled=false; return; } toast("Approved "+fmt(r.done)); loadWaiting(); })
        .catch(function(e){ toast(e&&e.message?e.message:"Could not approve"); if(btn) btn.disabled=false; });
    }
    box.querySelectorAll("[data-mw-q]").forEach(function(b){ b.onclick=function(){
      b.closest(".mw-ghead").querySelectorAll("[data-mw-q]").forEach(function(x){ x.classList.toggle("on", x===b); }); }; });
    function quality(scope){ var q=scope.querySelector("[data-mw-q].on"); return q?q.getAttribute("data-mw-q"):""; }
    box.querySelectorAll("[data-mw-all]").forEach(function(c){ c.onchange=function(){ var on=this.checked;
      c.closest(".mw-group").querySelectorAll("[data-mw-tick]").forEach(function(x){ x.checked=on; }); }; });
    box.querySelectorAll("[data-mw-approveall]").forEach(function(b){ b.onclick=function(){
      var g=b.closest(".mw-group"), names=[]; g.querySelectorAll("[data-mw-tick]").forEach(function(x){ if(x.checked) names.push(x.getAttribute("data-mw-tick")); });
      if(!names.length){ toast("Tick the ones to approve"); return; }
      if(kindOf(b)==="work") approveWork(names, quality(g), b); else approveReasons(names, b); }; });
    box.querySelectorAll("[data-mw-ok]").forEach(function(b){ b.onclick=function(){
      var n=b.getAttribute("data-mw-ok"), g=b.closest(".mw-group");
      if(kindOf(b)==="work") approveWork([n], quality(g), b); else approveReasons([n], b); }; });
    box.querySelectorAll("[data-mw-backopen]").forEach(function(b){ b.onclick=function(){
      var r=box.querySelector('[data-mw-backrow="'+b.getAttribute("data-mw-backopen")+'"]'); r.hidden=!r.hidden; if(!r.hidden) r.querySelector("input").focus(); }; });
    box.querySelectorAll("[data-mw-back]").forEach(function(b){ b.onclick=function(){
      var n=b.getAttribute("data-mw-back"), why=(box.querySelector('[data-mw-backwhy="'+n+'"]').value||"").trim();
      if(!why){ toast("Say why it is being sent back"); return; }
      b.disabled=true;
      var p=kindOf(b)==="work"?call({action:"act_reject", name:n, reason:why}):call({action:"mw_send_back", names:JSON.stringify([n]), reason:why}, "wm_missing_work");
      p.then(function(r){ if(r.error){ toast(r.error); b.disabled=false; return; } toast("Sent back"); loadWaiting(); })
        .catch(function(e){ toast(e&&e.message?e.message:"Could not send back"); b.disabled=false; });
    }; });
  }
  function deepLink(){
    var q=new URLSearchParams(window.location.search||"");
    if(q.get("tab")==="missing"){
      MW.farm=q.get("farm")||""; MW.from=q.get("from")||""; MW.to=q.get("to")||"";
      showTab("missing");
    } else if(q.get("assignment")){
      openEntry(q.get("assignment"), q.get("date")||"", q.get("emp")||"");
    }
  }

  window.addEventListener("beforeunload", function(ev){
    if(ST._dirty){ ev.preventDefault(); ev.returnValue=""; }
  });

  function boot(){
    var names = taskNamesReady();
    call({action:"a_roles"}).then(function(roles){
      ST.roles=roles;
      el("ac-who").textContent=(roles.user||"")+(roles.is_hr_head?" · HR Head":"");
      // history: which farms this person sees
      var wsMeta=call({action:"hist_meta"}).then(function(d){ ST.ws=d||{}; }).catch(function(){ ST.ws={}; });
      return names.then(function(){ return wsMeta; }).then(function(){ initEnter(); buildTabs(); deepLink(); });
    }).catch(function(e){ el("ac-who").textContent="Could not load."; });
  }
  // No window.frappe check before booting -- see the note in work-planner.js. csrf()
  // above already falls back to frappe.boot and then to the meta tag, so this page
  // works whether or not the global has appeared yet.
  if(el("ac-asg")) boot(); else document.addEventListener("DOMContentLoaded", boot);
})();