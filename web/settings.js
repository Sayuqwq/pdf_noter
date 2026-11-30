import {settingsLanguage} from './settings-language.js';
import {LEAF_COLORS, normalizePalette} from './annotation-palette.js';
import {sampleColor,samplerButton} from './color-sampler.js';

// Adapted from html_noter/extension/manager.js renderSettings/saveSettings:
// edit up to eight swatches and explicitly save the common palette.
export function createSettings({button, dialog, save, onChange = () => {}, onSaved = () => {}}) {
  const form = dialog.querySelector('form'), grid = dialog.querySelector('.settings-color-grid');
  const fieldset = dialog.querySelector('fieldset'), status = dialog.querySelector('[role="status"]');
  const close = dialog.querySelector('.settings-close'), submit = dialog.querySelector('[type="submit"]');
  const language=settingsLanguage(dialog,save);
  let current = normalizePalette(), busy = false;
  function apply(input) {
    const previous = current; current = normalizePalette(input);
    onChange(current, previous);
  }
  function render(colors) {
    grid.replaceChildren(); status.textContent = ''; status.classList.remove('error');
    colors.forEach((color, index) => {
      const row = document.createElement('div'); row.className = 'settings-color';
      const label = document.createElement('label'); label.textContent = `颜色 ${index + 1}`;
      const picker = document.createElement('input'); picker.type = 'color'; picker.value = color;
      picker.id = `settings-color-${index}`; picker.dataset.colorIndex = index; label.htmlFor = picker.id;
      picker.setAttribute('aria-label', label.textContent);
      const hex = document.createElement('input'); hex.type = 'text'; hex.value = color;
      hex.className = 'settings-color-hex'; hex.maxLength = 7; hex.pattern = '#[0-9a-fA-F]{6}'; hex.required = true;
      hex.spellcheck = false; hex.autocomplete = 'off'; hex.setAttribute('aria-label', `${label.textContent}十六进制值`);
      const validate = () => hex.setCustomValidity(/^#[\da-f]{6}$/i.test(hex.value) ? '' : '请输入 # 加六位十六进制颜色，例如 #c0ffb8');
      picker.addEventListener('input', () => { hex.value = picker.value; validate(); });
      hex.addEventListener('input', () => { validate(); if (hex.validity.valid) picker.value = hex.value.toLowerCase(); });
      const sample=initial=>sampleColor(value=>{
        if(!dialog.open||!picker.isConnected||busy)return;
        picker.value=value;hex.value=value;validate();
      },initial);
      picker.addEventListener('click',event=>{
        if(window.__pdfNoterNativeExitReady){event.preventDefault();sample(picker.value);}
      });
      const controls=document.createElement('div');controls.className='settings-color-pickers';
      controls.append(picker,samplerButton('吸取屏幕颜色 '+(index+1),()=>sample()));
      row.append(label, controls, hex); grid.append(row);
    });
  }
  function dismiss() { if (!busy) dialog.close(); }
  async function commit() {
    if (busy || !language.paletteVisible || !form.reportValidity()) return;
    const colors = [...grid.querySelectorAll('.settings-color-hex')].map(input => input.value.toLowerCase());
    const snapshot = normalizePalette({colors, defaultColor: current.defaultColor});
    busy = true; fieldset.disabled = true; close.disabled = true; submit.disabled = true;
    status.textContent = '正在保存…'; status.classList.remove('error');
    try {
      const saved = await save(snapshot); apply(saved); render(current.colors);
      status.textContent = '颜色配置已保存'; onSaved();
    } catch (error) {
      status.textContent = `保存失败，修改仍保留在此窗口。${error.message || error}`; status.classList.add('error');
    } finally { busy = false; fieldset.disabled = false; close.disabled = false; submit.disabled = false; }
  }
  button.addEventListener('click', () => { render(current.colors); language.revision(); dialog.showModal(); });
  close.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dismiss();
  });
  dialog.querySelector('#reset-annotation-colors').addEventListener('click', () => render(LEAF_COLORS));
  form.addEventListener('submit', event => { event.preventDefault(); commit(); });
  return {apply, loadLanguage:language.load, save:commit, get colors() { return [...current.colors]; }, get defaultColor() { return current.defaultColor; }};
}
