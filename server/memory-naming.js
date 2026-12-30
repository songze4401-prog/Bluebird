'use strict';

// Match the whole assertion on both sides. Never grant permission to save.
function assistantName(content) {
  return /^(?:用户(?:为|给)助手(?:取名|起名|改名)(?:为)?|助手(?:的名字是|名叫|叫|改名为|名字是)|用户称呼助手为)[“「]?([\p{Script=Han}A-Za-z0-9]{1,16})[”」]?[。！!]?$/u.exec(content)?.[1];
}

function groundedName(content, userText, quote) {
  const text = String(userText || '').trim();
  const match = /^(?:请?记住[，, ]*)?那?(?:以后|今后|从现在起)?你(?:就)?(?:叫|改名叫|改名为)[“「]?([\p{Script=Han}A-Za-z0-9]{1,16}?)[”」]?吧?[。！!]?$/u.exec(text);
  if (!match || /[吗呢么]|好不好|行不行|还是|或者|不要|别叫/.test(text)) return false;
  return match[1] === assistantName(content) &&
    (!quote || (text.includes(quote) && quote.includes(match[1])));
}

module.exports = { assistantName, groundedName };
