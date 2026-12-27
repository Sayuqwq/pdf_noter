import {uiText} from './ui-language.js';

const $=id=>document.getElementById(id);
const numberOf=value=>Number.isSafeInteger(value)&&value>0 ? String(value).padStart(3,'0') : '—';
const pad=value=>String(value).padStart(2,'0');
export function localTime(value){
  if(!value)return '—';
  const d=new Date(value);
  if(!Number.isFinite(d.getTime()))return '—';
  return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+
    pad(d.getHours())+':'+pad(d.getMinutes())+':'+pad(d.getSeconds());
}

export function createSyncDevices({api,post,route,current}){
  const refresh=$('sync-users-refresh'), status=$('sync-users-status');
  const table=$('sync-users-table'), detail=$('sync-detail');
  let serial=0,detailSerial=0;
  function paint(devices){
    const rows=document.createDocumentFragment();
    let mine='';
    for(const device of devices){
      const row=document.createElement('tr');
      if(device.self){
        row.dataset.self='';
        mine=numberOf(device.number);
      }
      for(const text of [numberOf(device.number),device.alias,localTime(device.joinedAt),localTime(device.lastSeenAt)]){
        const td=document.createElement('td');
        td.textContent=text;
        row.append(td);
      }
      if(device.self)row.cells[1].append(' · '+uiText('本机'));
      rows.append(row);
    }
    $('sync-my-number').textContent=mine;
    table.tBodies[0].replaceChildren(rows);
    table.hidden=!devices.length;
  }
  async function load(cached=false){
    const ticket=++serial;
    refresh.disabled=true;
    status.textContent='正在获取用户列表…';
    try{
      if(cached){
        const local=await api('/api/sync/devices');
        if(serial!==ticket)return;
        paint(local.devices);
      }
      const data=await post('/api/sync/devices');
      if(serial!==ticket)return;
      paint(data.devices);
      refresh.textContent='获取用户列表';
      status.textContent='';
    }catch(error){
      if(serial===ticket){
        refresh.textContent='重试连接';
        status.textContent=(table.hidden?'':uiText('当前显示上次的列表。')+' ')+error.message;
      }
    }finally{
      if(serial===ticket)refresh.disabled=false;
    }
  }
  refresh.onclick=()=>load();
  function configure(settings){
    ++serial;
    paint([]);
    $('sync-users').hidden=!settings.experimental;
    refresh.disabled=!settings.experimental||!settings.url||!settings.hasToken;
    status.textContent=refresh.disabled?'保存远端地址和认证令牌后即可获取编号。':'';
    if(!refresh.disabled)load(true);
  }
  detail.querySelector('[data-sync-close]').onclick=()=>detail.close();
  detail.addEventListener('close',()=>{detailSerial++;});
  async function show(session,id){
    if(session!==current() || !session.doc)return;
    const note=session.notes.find(n=>n.id===id);
    if(!note || note.inkOnly)return;
    const ticket=++detailSerial;
    const stamp=note.updatedAt||note.createdAt||'';
    const saved=session.savedNotes?.find(n=>n.id===id);
    const dirty=!saved||JSON.stringify(saved)!==JSON.stringify(note);
    const message=$('sync-detail-status');
    $('sync-detail-number').textContent='—';
    $('sync-detail-alias').textContent='—';
    $('sync-detail-time-label').textContent='修改时间';
    $('sync-detail-time').textContent=localTime(stamp);
    message.textContent='正在读取修改记录…';
    detail.showModal();
    try{
      const data=await post(route(session,'detail'),{id,stamp,dirty});
      if(ticket!==detailSerial || !detail.open)return;
      if(session!==current()){detail.close();return;}
      $('sync-detail-number').textContent=data.number?numberOf(data.number):uiText(data.source==='unknown'?'暂无记录':'尚未登记');
      $('sync-detail-alias').textContent=(data.alias||'—')+(data.self?' · '+uiText('本机'):'');
      $('sync-detail-time').textContent=localTime(data.modifiedAt);
      if(data.source==='commit')$('sync-detail-time-label').textContent='提交时间';
      message.textContent=data.source==='editing'?'本次修改尚未保存。':
        data.source==='commit'?'没有单独的修改时间，显示此对象的 Git 提交时间。':'';
    }catch(error){
      if(ticket===detailSerial)message.textContent=error.message;
    }
  }
  return {configure,show};
}
