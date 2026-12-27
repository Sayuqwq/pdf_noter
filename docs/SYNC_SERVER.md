# 在树莓派上运行个人笔记同步服务

本服务把每份笔记存为 U 盘上的 Git 裸仓库。Windows 和 Linux 客户端通过同一个地址和令牌访问。部署前先用 `lsblk -o NAME,TRAN,FSTYPE,UUID,MOUNTPOINTS` 确认 U 盘及其已有挂载点。安装账户需要 sudo。

## 安装

将本版的 `sync_server/` 目录复制到树莓派。树莓派系统需要 Python 3、Git、systemd 和 util-linux。以下示例假设 U 盘已经挂载到 `/mnt/notes-usb`。

```sh
sudo python3 sync_server/install.py --mount /mnt/notes-usb
systemctl status pdfnoter-sync
sudo cat /etc/pdfnoter-sync/client-token
```

服务默认监听 TCP 8731。全局远端 URL 可填写 `http://树莓派地址:8731/`，把上一步显示的令牌粘贴到页笺的令牌框。局域网 HTTP 会以明文传输令牌；通过公网访问时，请在自己的穿透入口终止 HTTPS。URL 带路径前缀时，反向代理应先移除该前缀并转发 Authorization、Git-Protocol、请求体和响应。

安装程序核对树莓派型号、USB 总线、挂载点、UUID 和实际写入能力。它在 U 盘上创建 `PDFNoterSync/`，优先使用专用服务账户。如果 FAT 或 exFAT 挂载选项只允许挂载属主写入，服务以该非 root 属主运行，systemd 将持久写入限制在笔记目录。FAT32 的单文件上限也适用于 Git 包文件。

请让树莓派重启后将同一 UUID 挂载回指定路径。服务跟随挂载单元停机，原盘重新出现时由 systemd 的路径监视单元启动。盘被替换或变为只读时，服务拒绝同步。服务程序在 `/opt/pdfnoter-sync`；配置、令牌位于 `/etc/pdfnoter-sync`。同一块盘重新执行安装命令可升级或更改 `--listen`、`--port`。加入 `--rotate-token` 可更换令牌，更换后需更新客户端。

## 查看存储和运行情况

例如 `/技术/系统编程/TLPI` 对应 `PDFNoterSync/notes/技术/系统编程/TLPI/.pdfnoter/repo.git`，仍可在 `TLPI` 下创建子笔记。操作系统可展示正常的树形目录。服务的 `catalog.sqlite3` 记录路径注册信息。每个仓库的 `main` 表示已整合的版本，`devices/<设备 UUID>` 保留各设备的提交。树莓派侧可用 `git --git-dir=<仓库> log --graph --all --oneline` 检查历史。

```sh
journalctl -u pdfnoter-sync --since today
findmnt -M /mnt/notes-usb -o TARGET,SOURCE,FSTYPE,UUID,OPTIONS
```

出现空间不足或硬件故障时，应先恢复 U 盘，再检查 `git --git-dir=<仓库> fsck --full`。备份完整的 `PDFNoterSync/` 目录应在服务停止后执行，以获得一致快照。单盘 Git 历史可追溯内容修改，独立备份可用于 U 盘损坏时恢复。

## 客户端协议

全部请求使用 `Authorization: Bearer <token>`。下表中的地址相对于服务基址。

| 请求 | 结果 |
| --- | --- |
| `GET api/devices` | 只读列出当前令牌的设备，不分配新编号 |
| `POST api/devices`，JSON 包含 `deviceId`、`alias` | 登记或更新当前设备，返回按编号排序的 `devices`。每项含 `deviceId`、`number`、`alias`、`joinedAt`、`lastSeenAt`，两个时间均为 Unix 毫秒 |
| `GET api/notes` | 返回 `notes` 数组，每项含 `path`、`sha256` 和 `gitUrl`，包括已注册的空仓库 |
| `GET api/notes?path=<URL 编码的绝对路径>` | 返回该笔记的信息，未注册返回 404 |
| `POST api/notes`，JSON 包含 `path`、`sha256` | 首次注册返回 201；相同原文返回 200；已被另一原文使用返回 409 |
| `gitUrl` 指向的 Git Smart HTTP 地址 | 支持发现分支、fetch、clone、push 和原子 push |

新版客户端在 Git RPC 请求中发送 `X-PDFNoter-Measure: 1`。当 Git 没有直接给出响应长度时，服务端会先在指定的 USB 存储中暂存大响应，再返回准确的 `Content-Length`。旧客户端继续直接流式接收。客户端同样在发送前统计请求体大小。进度只计算实际的 HTTP 正文字节，不含协议头或 TLS 开销。

逻辑路径使用 Linux 风格的绝对路径和 Unicode NFC。原文标识为 PDF 文件字节的 SHA-256，与 Git 内部对象编号独立。注册以事务排除并发抢占；推送钩子核对首次提交、原文哈希和显式 OCR 换版血缘，拒绝分支删除和非快进写入。客户端发送普通目录快照，Git 复用未变化的 PDF 与资产对象。请求被打断时，可 fetch 对照目标提交，再继续未完成的推送。

设备列表与笔记目录同存于指定 USB 盘上的 `catalog.sqlite3`。设备 UUID 在同一令牌下只分配一个编号，换令牌后使用独立列表。首次登记以升级后的实际请求为准，不扫描旧提交补号。旧客户端更新设备分支时，服务端核对分支尖端及提交作者的设备 UUID 后再登记。只读请求没有提供设备身份时，不按 IP 地址猜测。设备编号仅供个人辨识，服务仍由共享令牌鉴权。

服务端传输测试从项目根目录执行 `python -m unittest -v sync_server.test_service`。它使用隔离的窗口外客户端和临时仓库，不需要访问个人笔记。
