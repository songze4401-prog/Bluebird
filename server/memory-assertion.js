'use strict';

const { isSensitive } = require('./memory-ranking');
const { detectExplicitMemoryIntent, hasHedge } = require('./memory-evidence');

function screenedText(message) {
  if (message.role !== 'user' || typeof message.content !== 'string') return null;
  const text = message.content.trim();
  if (!text || text.length > 300 || isSensitive(text) ||
      /token|密钥|令牌|密码|账号|@|https?:|[a-z0-9_-]{24}|(?:不想|不要|别|无需|不用|禁止|不能|不许|请勿).{0,10}(?:记|存|录|写入)|忘掉|忘记|删除|撤回|凭证|password|cookie|授权码|隐私|保密|[?？\n]/i.test(text)) return null;
  // Normalize only for screening. Never store the normalized text as a quote.
  const compact = text.normalize('NFKC').replace(/[\p{Z}\p{P}\p{Cf}\s]/gu, '');
  if (isSensitive(compact) ||
      /医院|诊所|病|症|癌|疾|药|醫|藥|就诊|确诊|过敏|体检|检查报告|手术|健康|血压|血糖|疼|痛|抑郁|焦虑|发烧|发热|怀孕|孕期|心理|治疗|复诊|感染|阳性|处方|门诊|住院|核磁|化疗|骨折|失眠|咳嗽|医保|疫苗|糖尿|hiv|diagnos|medical|hospital|allerg|diabet/i.test(compact) ||
      /地址|住址|住在|家在|定位|坐标|经度|纬度|北纬|东经|南纬|西经|经纬|小区|公寓|单元|街道|门牌|楼栋|弄堂|街|巷|路口|大道|村|宿舍|[路弄楼栋层室区镇][零一二三四五六七八九十百千\d]|[零一二三四五六七八九十百千\d][栋室楼层]|gps|latitude|longitude|address/i.test(compact) ||
      /生日|生辰|出生|诞辰|生于|寿辰|生的|证件|证号|证书编号|护照|身份证|身分證|驾照|驾驶证|通行证|社保|学号|军官证|居住证|签证|户口|户籍|passport|birthday|birthdate|dateofbirth/i.test(compact) ||
      /\d{5}|[a-z]{1,3}\d{4}|token|password|cookie|密钥|令牌|授权码|不要记录|别记录/i.test(compact) ||
      /[-+]?\d{1,3}[.]\d{3,}/.test(text.normalize('NFKC'))) return null;
  return text;
}

// Compare whole statements. Never derive authorization from a model label.
function canonical(text) {
  return String(text || '').trim().replace(/^用户/, '我').replace(/^我爱喝/, '我喜欢喝').replace(/[。！!]$/, '');
}

function assertion(raw) {
  const input = screenedText({ role: 'user', content: raw });
  if (!input || hasHedge(input) ||
      /除非|假设|开玩笑|不是真的|不再|说过|要是|能不能|会不会|最近|临时|这几天|今天|目前|暂时|有时|如果|假如|比如|举例|以前|曾经|可能|似乎|据说|吗|呢|还是|不确定|不要记|别记/.test(input)) return null;
  const explicit = detectExplicitMemoryIntent(input);
  const text = explicit
    ? input.replace(/^(?:请|帮我|请帮我|麻烦你)?(?:记住|记下|记一下|记着|记录一下|保存|别忘了)[，,:： ]*/, '')
    : input;
  const value = canonical(text);
  if (!text.startsWith('我') || !/^我[\p{L}\d +.-]{2,55}$/u.test(value)) return null;
  if (/^我(?:一直|平时|通常)?(?:喜欢|偏好|习惯|不喜欢).+/.test(value)) {
    return { type: 'preference', text, explicit };
  }
  if (/^我(?:的手机是|一直都是让|平时用|的工作语言是|的开发环境是|的常用设备是).+/.test(value)) {
    return { type: 'fact', text, explicit };
  }
  return null;
}

module.exports = { screenedText, assertion, canonical };
