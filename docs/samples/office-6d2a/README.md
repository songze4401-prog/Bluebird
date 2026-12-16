# 阶段 6D2A 三格式交付样例

同源会议纪要 DOCX + PDF + 行动项 XLSX，一次 `prepareBundleAsync` 串行生成，模型未参与。
本轮只提供下载与另存；PDF 阅读器属于 6D2B，本文不宣称支持分页阅读。

| 文件 | 格式 | 字节 | SHA-256 | 校验 |
| --- | --- | ---: | --- | --- |
| 会议纪要.docx | docx | 12774 | b6b7f4d4f8960a4cb126cba26e83a472262e835ccf385981ee83fa1e6151aedb | 同步清单+异步深校验通过 |
| 会议纪要.pdf | pdf | 136935 | 463e86415a8d537140673ecfb497688307ccb6d9162a5d419901b2d31dcd5d40 | 同步清单+异步深校验通过 |
| 行动项.xlsx | xlsx | 4427 | 9fd9588ab576b8ba1f33a555ec0d4f1dbbf53a53abf985e98041623389d15aaa | 同步清单+异步深校验通过 |

## 实测

- 端到端（规格校验 → DOCX Worker → 共享排版/PDF → XLSX → 发布 → 深校验）：31647 ms。
- 转换队列：峰值 1 / 上限 2，本轮进入 1 次，结束 active=0、queued=0。
- 排版资源：已创建共享排版资源；同源 DOCX 渲染一次，PDF 直接取本次已验证字节。
- 引擎可执行文件与字体目录不写入交付说明；只读检查用 `node scripts/office-pdf-delivery-samples.js --check`。
- 真实模型调用未发生；HTTP/任务链路证据见 `tests/office-pdf-delivery-6d2a.test.js`（模拟模型 + 可控排版器）。
