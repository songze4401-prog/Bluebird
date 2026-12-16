# Windows 完整版构建

在 Windows x64 上从确定的发布提交构建。仓库根目录和 desktop/ 分别用 npm ci 安装对应锁文件中的依赖。

在 PowerShell 中设置这些绝对路径。

| 变量 | 用途 |
| --- | --- |
| BLUEBIRD_PACKAGE_NODE | 支持当前后端版本的 Windows x64 Node.js，包含 node.exe 和 LICENSE |
| BLUEBIRD_PACKAGE_OFFICE | 已解包的 Windows 离线 LibreOffice，包含 program/soffice.com 和运行组件 |
| BLUEBIRD_PACKAGE_FONTS | 确认可再分发的字体目录 |
| BLUEBIRD_PACKAGE_NOTICES | 对应版本的第三方许可和署名文件 |
| BLUEBIRD_PACKAGE_SCRATCH | 暂存目录，建议放到有充足空间的磁盘 |
| BLUEBIRD_PACKAGE_OUTPUT | 安装包输出目录 |
| BLUEBIRD_PACKAGE_ELECTRON_DIST | 可选，使用与 desktop/package-lock.json 相同版本的 Electron 离线发行目录 |

在 desktop/ 运行 npm run dist。构建会导出 Web 产物，从 Git 跟踪的源码收集后端，安装锁定的生产依赖，然后生成离线 NSIS 安装包。安装版启动本地后端，使用本机动态端口，数据与工作区写到 Electron 用户数据目录。模型配置由使用者自行填写。

发布前在干净的 Windows x64 环境核对首次启动、模型设置、Word/Excel/PDF 生成和阅读、应用退出、覆盖安装保留数据和卸载。按发行版本保留组件来源、许可证和哈希。
