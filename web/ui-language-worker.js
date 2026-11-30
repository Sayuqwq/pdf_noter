import {validatedMessages} from './language-catalog.js';

self.onmessage = async ({data:locale}) => {
  try {
    const read = async name => {
      const response = await fetch('./locales/'+name+'.json', {cache:'no-cache'});
      if(!response.ok)throw Error('Language pack unavailable');
      return response.json();
    };
    const [base,pack] = await Promise.all([read('zh-CN'),read(locale)]);
    if(pack.locale!==locale)throw Error('Invalid language pack');
    self.postMessage({progress:65});
    const messages=validatedMessages(base,pack);
    self.postMessage({messages,revision:pack.revision,version:pack.version});
  } catch {self.postMessage({failed:true});}
};
