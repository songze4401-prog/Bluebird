# 6B+3 · V9 内置 Word / PDF 阅读器

6D2B 起同一阅读器宿主也承接 PDF：PDF 不取 Word 摘要，按
`pagePreview.formatsAvailability.pdf` / `pdfReader` 直接打开；没有 LibreOffice 仍可阅读历史 PDF。

聊天交付卡和任务中心的「领取文件」共用 OfficeDeliveryCard。DOCX 先展示可滚动的摘要，点「分页阅读」才准备排版。摘要可能被截断。更多菜单支持返回摘要、下载原件、另存和切换低内存模式。搜索按页定位，有可靠坐标时显示命中框。键盘使用 PageUp、PageDown、Home、End 和 Esc，输入框编辑时保留文本操作。

## 部署与回滚

参见 [分页服务](office-preview-service.md)。服务器配置离线引擎、字体和 BLUEBIRD_OFFICE_PAGE_PREVIEW=1 后才有分页入口。旧服务、能力关闭或缺引擎时继续提供摘要和原件。关闭分页开关并刷新能力即可回退。生成开关独立。客户端不会自行安装引擎。

## 生命周期

V9Provider 持有单一阅读器。lib/api 负责带认证的二进制响应与 HTTP 错误，lib/adapters 转换 DTO 并管理 Web Blob URL 或原生临时文件。控制器处理 202 轮询续租、后台暂停、前台对账、显式重试和版本切换。退出释放图片、计时器和请求。页图传输在取消后等待旧请求结束才还槽。普通模式最多两个请求，保留当前与相邻页。低内存模式单请求、仅保留当前页。新旧清晰度替换期间可能短暂同时存在两份同页 URL。

## Chromium 联调记录

Windows 本机通过 Expo Web 导出、隔离数据目录、真实服务与离线 LibreOffice 联调。用仓库 report 示例数据生成并提交四页 DOCX 任务。首次点击到阅读器容器可见 59 ms，至第一张页图解码可读 46520 ms，超过 5 秒目标。重复打开实测 162 ms、328 ms，另一次窄屏测试 1986 ms。均为单次观测，负载和视口不同，不能保证 500 ms。下载字节 SHA-256 与任务原件一致。未采用常驻转换进程。

[聊天](samples/office-reader/chat.png) · [任务详情](samples/office-reader/tasks-detail.png) · [摘要](samples/office-reader/summary2.png) · [准备](samples/office-reader/loading.png) · [首页](samples/office-reader/first.png) · [跨页表格](samples/office-reader/table2.png) · [搜索跳到第 4 页](samples/office-reader/hit.png) · [深色窄屏](samples/office-reader/dark.png) · [模拟缺引擎](samples/office-reader/degraded.png)

用浏览器请求拦截模拟 40 页，页图复用样例 PNG、延迟 75 ms。每轮从摘要打开、End、连续 PageUp、Home、放大、输入搜索、关闭。10 轮共 110 次请求，fetch 峰值由 4 降到 2，Blob URL 峰值 3，每轮关闭后均为 0。输入自动化操作耗时 9–23 ms，不代表设备帧率。模拟 navigator.deviceMemory=2 另跑 3 轮，峰值单请求，URL 峰值 2，关闭后为 0。未测真实大文档内存峰值。窄屏为 Web 视口，原生文件清理、双指手势、旋转、系统返回和读屏仍需真机复核。

专项回归运行 npx jest --runInBand office-page-reader。分别核对 API、控制器与界面测试，并运行类型、lint、接口登记、文档计数和依赖检查。
