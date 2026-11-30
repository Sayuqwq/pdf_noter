// Theme state is supplied and persisted by the application.
export function createTheme({select, onChange} = {}) {
  let value = 'white';
  function apply(next) {
    value = next === 'warm' ? 'warm' : 'white';
    document.documentElement.dataset.theme = value;
    if (select) { select.value = value; select.title=`颜色主题：${value==='warm'?'暖色':'白色'}`; }
    return value;
  }
  if (select) select.addEventListener('change', () => {
    apply(select.value);
    if (onChange) onChange(value);
  });
  apply(value);
  return {apply, get value() { return value; }};
}
