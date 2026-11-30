import {languageInfo,switchLanguage,uiText} from './ui-language.js';
import {releases} from './version-history.js';

export function settingsLanguage(dialog, save){
  const tabs=[...dialog.querySelectorAll('[data-settings-tab]')];
  const selector=dialog.querySelector('#ui-language'), meter=dialog.querySelector('#ui-language-progress');
  const errorText=dialog.querySelector('#ui-language-error');
  let choice=0, currentTab='general';
  function showCategory(tab,focus=false){
    currentTab=tab.dataset.settingsTab;
    for(const entry of tabs){
      const selected=entry===tab;
      entry.setAttribute('aria-selected',String(selected));entry.tabIndex=selected?0:-1;
      dialog.querySelector('#'+entry.getAttribute('aria-controls')).hidden=!selected;
    }
    if(focus)tab.focus();
  }
  for(const [index,tab] of tabs.entries()){
    tab.addEventListener('click',()=>showCategory(tab));
    tab.addEventListener('keydown',event=>{
      const next={ArrowUp:(index+tabs.length-1)%tabs.length,ArrowDown:(index+1)%tabs.length,Home:0,End:tabs.length-1}[event.key];
      if(next!==undefined){event.preventDefault();showCategory(tabs[next],true);}
    });
  }
  function revision(){
    const {language,revision}=languageInfo();selector.value=language;
    const behind=language==='zh-CN'?0:Math.max(0,releases.length-revision);
    dialog.querySelector('#ui-language-revision').textContent=behind?uiText('落后简体中文 {0} 版',behind):uiText('已是最新 · 0 版');
  }
  document.addEventListener('pdf-noter-language',revision);
  async function selectLanguage(locale,persist){
    const id=++choice;errorText.hidden=true;
    const timer=setTimeout(()=>{if(id===choice)meter.hidden=false;},120);
    try{
      await switchLanguage(locale,{save:persist?value=>save({uiLanguage:value}):null,
        progress:value=>{meter.querySelector('progress').value=value;}});
    }catch{
      if(id===choice){errorText.textContent=uiText('无法切换语言，请重试。');errorText.hidden=false;}
    }finally{
      clearTimeout(timer);if(id===choice){meter.hidden=true;revision();}
    }
  }
  selector.addEventListener('change',()=>selectLanguage(selector.value,true));
  return {revision,load:locale=>locale&&locale!=='zh-CN'?selectLanguage(locale,false):undefined,
    get paletteVisible(){return currentTab==='palette';}};
}

