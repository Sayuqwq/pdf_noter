import {readerFetch} from './window-access.js';

// Normal motion comes from pointer capture. Windows supplies only the extra
// relative travel that absolute browser coordinates lose at a desktop edge.
export function readResizeMotion(event,direction,onMotion) {
  if(window.pdfNoterLinux||event.pointerType!=='mouse'||document.documentElement.dataset.readerAccess!=='desktop')return null;
  const controller=new AbortController();
  let active=false,closed=false,finish=null,timer=0,lastX=0,lastY=0;
  function finishRelease(){
    clearTimeout(timer);const fn=finish;finish=null;fn?.();
  }
  async function read(){
    try{
      const response=await readerFetch('/api/window/resize-motion',{method:'POST',signal:controller.signal,
        headers:{'X-Pdf-Noter':'1','Content-Type':'application/json'},body:JSON.stringify({direction})});
      if(!response.ok||!response.body)return;
      const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
      while(!closed){
        const {value,done}=await reader.read();if(done||closed)break;
        buffer+=decoder.decode(value,{stream:true});let newline;
        while((newline=buffer.indexOf('\n'))>=0){
          const [nx,ny]=JSON.parse(buffer.slice(0,newline));buffer=buffer.slice(newline+1);
          active=true;
          if(nx===lastX&&ny===lastY)continue;
          const dx=(nx-lastX)/devicePixelRatio,dy=(ny-lastY)/devicePixelRatio;
          lastX=nx;lastY=ny;onMotion(dx,dy);
        }
      }
    }catch(error){if(!controller.signal.aborted)console.warn('Resize motion stream:',error.message);}
    finally{active=false;finishRelease();}
  }
  read();
  return {
    get releasing(){return !!finish;},
    drain(fn){
      if(!active||closed)return false;
      if(!finish){finish=fn;timer=setTimeout(finishRelease,100);}
      return true;
    },
    close(){closed=true;finish=null;clearTimeout(timer);controller.abort();}
  };
}
