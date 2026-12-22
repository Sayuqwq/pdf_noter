// The four marked directions are absolute. A drag previews each new quadrant;
// the whole drag has one reading-history endpoint.
export function createRotationDial(dial, reset, {begin,change,end}) {
  const ring=dial.querySelector('.rotation-ring'), choices=[...dial.querySelectorAll('[data-turn]')];
  let drag=null;
  function show(q){
    dial.style.setProperty('--dial-angle',q*90+'deg');
    for(const button of choices)button.setAttribute('aria-pressed',String(Number(button.dataset.turn)===q));
  }
  function choose(q){if(begin()){change(q);end();}}
  for(const button of choices)button.addEventListener('click',()=>choose(Number(button.dataset.turn)));
  reset.addEventListener('click',()=>choose(0));
  function move(e){
    if(e.pointerId!==drag)return;
    const b=ring.getBoundingClientRect(),x=e.clientX-b.left-b.width/2,y=e.clientY-b.top-b.height/2;
    if(Math.hypot(x,y)<b.width*.2)return;
    change((Math.round(Math.atan2(x,-y)*2/Math.PI)+4)%4);
  }
  function finish(){if(drag===null)return;drag=null;end();}
  ring.addEventListener('pointerdown',e=>{
    if(drag!==null||e.button!==0||!begin())return;
    e.preventDefault();drag=e.pointerId;ring.setPointerCapture(drag);move(e);
  });
  ring.addEventListener('pointermove',move);
  ring.addEventListener('pointerup',e=>{if(drag===e.pointerId){move(e);finish();}});
  ring.addEventListener('lostpointercapture',finish);
  window.addEventListener('blur',finish);
  return {show,finish};
}
