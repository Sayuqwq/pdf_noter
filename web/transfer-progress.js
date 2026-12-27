import {uiText} from './ui-language.js';

const units = ['B','KiB','MiB','GiB','TiB'];
const stages = {
  prepare:'正在准备', snapshot:'生成本地快照', lookup:'连接远端', fetch:'获取远端提交',
  enumerate:'枚举对象', count:'统计对象', compress:'压缩对象', receive:'接收对象',
  send:'发送对象', resolve:'解析差异', check:'检查对象', unpack:'解包对象',
  checkout:'更新文件', history:'更新提交树', archive:'准备快照文件', extract:'解压文件',
  verify:'校验文件', commit:'创建本地提交', device:'推送设备分支', merge:'合并笔记',
  publish:'更新主分支', save:'保存到本机', apply:'应用远端更新', download:'正在下载',
  reuse:'复用本机文件', stage:'准备下次启动更新', queued:'等待执行', retry:'等待重试',
  locate:'查找本机副本', tree:'读取远端目录', running:'同步处理中', index:'核对批注记录',pack:'计算传输大小',
  original:'校验本地原文',assets:'核对批注附件',editions:'核对译本'
};

export function byteSize(n) {
  let i=0;
  while(n>=1024 && i<units.length-1){n/=1024;i++;}
  return n.toFixed(i ? 1 : 0) + ' ' + units[i];
}

export function transferMetrics(p,now=Date.now()) {
  const {stage,items,itemTotal,bytes,total,bytesPerSecond,updatedAt}=p;
  const parts=[];
  let fraction=null;
  if(Number.isFinite(bytes) && bytes>=0){
    let size=byteSize(bytes);
    if(total>0){
      size+=' / '+byteSize(total);
      fraction=Math.min(1,bytes/total);
    }
    parts.push(size);
  }
  if(Number.isFinite(items) && items>=0){
    parts.push(uiText('对象')+' '+items+(itemTotal>0?' / '+itemTotal:''));
    // A Git pack can contain a few tiny objects followed by one huge PDF.
    // The object count is never a proxy for transfer byte progress.
    if(fraction===null && itemTotal>0 && stage!=='receive' && stage!=='send')
      fraction=Math.min(1,items/itemTotal);
  }
  const speed=Number.isFinite(bytesPerSecond) ? byteSize(now-updatedAt<=1000?bytesPerSecond:0)+'/s' : '';
  return {text:parts.join(' · '),speed,fraction};
}

export function transferSummary(job) {
  const amounts=job?.transferred;
  if(!amounts)return '';
  return [amounts.receive && uiText('已下载')+' '+byteSize(amounts.receive),
    amounts.send && uiText('已上传')+' '+byteSize(amounts.send)].filter(Boolean).join(' · ');
}

// Keep the same meter when moving from a dialog to the background stack.
export function createTransferView() {
  const el=document.createElement('div');
  el.className='transfer-progress';
  el.translate=false;
  const heading=document.createElement('strong'), speed=document.createElement('span');
  const detail=document.createElement('span'), bar=document.createElement('progress');
  const documentName=document.createElement('span');
  documentName.className='transfer-document';
  heading.className='transfer-label';
  speed.className='transfer-speed';
  detail.className='transfer-details';
  bar.max=1;
  el.append(documentName,heading,speed,bar,detail);
  const set=(node,value)=>{if(node.textContent!==value)node.textContent=value;};
  return (host,title,p={},extra='',filename='')=>{
    if(!host){el.remove();return;}
    const label=[title,uiText(stages[p.stage]||stages.prepare)].filter(Boolean).join(' · ');
    const {text,speed:rate,fraction}=transferMetrics(p);
    const percent=fraction===null?'':Math.floor(fraction*100)+'%';
    const info=[text,percent,extra].filter(Boolean).join(' · ');
    set(documentName,filename);
    documentName.hidden=!filename;
    documentName.title=filename;
    set(heading,label);
    set(speed,rate);
    set(detail,info);
    detail.hidden=!info;
    el.dataset.stage=p.stage||'prepare';
    bar.setAttribute('aria-label',[filename,label,info,rate].filter(Boolean).join(' · '));
    bar.hidden=fraction===null;
    bar.value=fraction??0;
    if(el.parentElement!==host)host.append(el);
  };
}
