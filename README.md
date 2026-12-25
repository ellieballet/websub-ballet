# WebSub 网页外挂字幕 & 芭蕾字幕共享库

- **在线字幕站主页**：<https://ellieballet.github.io/websub-ballet/>
- **最新版插件下载**：<https://github.com/ellieballet/websub-ballet/releases/latest>

---

## 插件特点

- **全网站通用**：在任意 HTML5 视频网站（包括内嵌 `iframe` 播放器）加载外挂字幕，自动跟随播放进度、暂停、拖动进度条、倍速与全屏。
- **多格式支持**：`SRT` / `WebVTT` / `ASS` / `SSA`，自动兼容 UTF-8 / UTF-16 / GB18030 / Windows-1251（俄语）编码，支持 ASS 原生多图层排版、定位与渐变。
- **内置在线字幕库**：在插件内直接搜索或自动匹配本站共享的字幕，一键加载，作者更新字幕后无需重装插件。
- **丰富自定义**：时间轴偏移微调（`±0.1s` / `±0.5s` / `±2s`）、字号/最大宽度/颜色/描边/背景透明度、鼠标直接拖拽定位、双语切换（双语 / 仅中文 / 仅外语）、全屏悬浮条与快捷键。

## 安装方法（Chrome / Edge）

1. 前往 [Releases 最新版本页面](https://github.com/ellieballet/websub-ballet/releases/latest) 下载 `WebSub-v*.zip`，右键解压到本地任意固定文件夹（可以直接解压到当前文件夹，得到目标文件夹 `web-subtitle-extension`）。
2. 浏览器打开 `chrome://extensions/`（Edge 打开 `edge://extensions/`）。
3. 开启右上角 **开发者模式**。
4. 点击 **加载已解压的扩展程序**，选中解压后的文件夹（`web-subtitle-extension`）。
5. 建议将工具栏的 `CC` 图标固定，刷新视频网页即可使用。

## 页面快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Alt + H` | 显示 / 隐藏字幕 |
| `Alt + ,` 或 `Alt + [` | 字幕提前 `0.5s`（按住 `Shift` 为 `-0.1s`） |
| `Alt + .` 或 `Alt + ]` | 字幕延后 `0.5s`（按住 `Shift` 为 `+0.1s`） |
| `Alt + 0` | 重置时间偏移为 `0.0s` |
| `Alt + B` | 循环切换双语模式（双语 / 仅中文 / 仅外语） |
| `Alt + M` | 显示 / 隐藏网页悬浮控制条（全屏可用） |
| `Alt + L` | 锁定 / 解锁字幕拖拽（开启鼠标穿透） |

---

<details>
<summary><strong>作者日常更新速查（ellieballet 自用）</strong></summary>

### 1. 新增或修改字幕
1. 把 `.srt` / `.vtt` / `.ass` / `.ssa` 放进 `subtitles/`（推荐按舞者建子文件夹，如 `subtitles/maria-alexandrova/`）。
2. （推荐）在字幕旁边新建一个**同名 `.txt` 文件**，把对应的视频网址（或直接把 B 站/YouTube 的分享文案）粘贴进去即可；也可以顺手写一行 `标题: xxx` 或 `备注: xxx`。脚本会自动提取并清理链接，网页会显示「B站原视频 ↗」，插件打开该视频时也会自动匹配字幕！
3. 双击运行 **`双击更新字幕目录与打包插件.bat`**（自动刷新 `index.json`）。
4. 打开 **GitHub Desktop** → 填一句更新说明 → 点 **Commit to main** → 点 **Push origin**，约 1 分钟后网页和所有人的插件都会同步最新字幕！

### 2. 更新插件并发布新版
1. 修改 `web-subtitle-extension/manifest.json` 里的 `"version"`（如 `1.1.0` → `1.2.0`），并在 `catalog-meta.json` 修改 `releaseNotes`。
2. 双击运行 **`双击更新字幕目录与打包插件.bat`**，会自动更新 `version.json` 并在 `dist/` 生成 `WebSub-v1.2.0.zip`。
3. 用 **GitHub Desktop** 提交并推送（**Push origin**）。
4. 在 GitHub 网页右侧点 **Releases → Create a new release**，Tag 填 `v1.2.0`，把 `dist/WebSub-v1.2.0.zip` 拖进去点 **Publish release**。所有老用户打开插件时就会收到新版更新提醒！

</details>
