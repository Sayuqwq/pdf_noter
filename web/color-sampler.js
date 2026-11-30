let sampler;
export function configureColorSampler(callback) { sampler=callback; }
export async function sampleColor(apply,initial) {
  const color=await sampler?.(initial);
  if(/^#[\da-f]{6}$/i.test(color||''))apply(color.toLowerCase());
}
export function samplerButton(label,choose) {
  const button=document.createElement('button');
  button.type='button';button.title=label;button.setAttribute('aria-label',label);
  button.className='sample-color';
  button.innerHTML='<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 4 4M4 20l4-1 10-10-3-3L5 16zM16 5l2-2 3 3-2 2"/></svg>';
  button.addEventListener('pointerdown',e=>e.preventDefault());
  button.addEventListener('click',async()=>{
    if(button.getAttribute('aria-busy')==='true')return;
    button.setAttribute('aria-busy','true');
    try{await choose();}finally{button.removeAttribute('aria-busy');}
  });
  return button;
}
