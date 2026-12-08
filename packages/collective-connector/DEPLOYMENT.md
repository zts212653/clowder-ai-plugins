# 独立 Collective Service：HTTPS 云服务器部署

共享服务器运行同版本的 Collective Service 和 Client。每位成员在自己的电脑运行 Café 和 Collective 插件，
经 HTTPS 和 SSE 主动连接服务器，个人电脑使用现有出站网络即可。猫、家内线程和 Works 原件留在各自 Café。

```text
成员 A 浏览器 + Café ── HTTPS / SSE ─┐
                                     ├─ Caddy 或 Nginx :443 ── 127.0.0.1:5201 Service
成员 B 浏览器 + Café ── HTTPS / SSE ─┘
```

选定一个稳定的域名，例如 `collective.example.com`，在登录、邀请和配对中统一使用该站点的 HTTPS 根地址。
部署时替换示例域名、服务器账户、证书位置和 Café origin。域名和证书尚未就绪时，可选用下文的 SSH 回环入口。

云服务器可从 1 vCPU、1–2 GiB 内存和 5 GiB 可用磁盘起步。Caddy 或 Nginx 对外监听 80/443，80
用于证书签发或跳转 HTTPS。管理 SSH 仅对受控来源开放。Service 使用专用非 root 账户，5201 只监听服务器回环地址。

## 安装与启动

使用 Node 24+，在目标服务器安装与发布回执一致的精确版本。图片读取依赖包内声明的 `sharp`；
视频取帧和音频元数据依赖服务器 PATH 中的 `ffmpeg`、`ffprobe`。没有转写服务时，音频仍可上传和播放，
猫的音频读取明确返回 `transcription_unavailable`，不会伪造转写。

若服务器已有家里同协议的本机 ASR，可显式同时设置 `COLLECTIVE_STT_URL=http://127.0.0.1:9876` 和
`COLLECTIVE_STT_MODEL=<该服务实际模型名>`。只接受 loopback，调用前核 `/health` 的 `status/model/backend`，
模型身份不符、服务离线或返回无效时不发送音频或返回“转写不可用”；取消和撤权仍由原读取链处理。
请求使用既有 `/v1/audio/transcriptions` multipart 协议。CLI 不安装、不启动、不下载 ASR，也不借用某位成员
电脑上的转写服务。环境配置修改后重启 Service；未配置时不探测默认端口。

先把下列 `<发布回执中的版本>` 替换为实际版本，不使用漂移的 `next` 作为部署记录：

```sh
COLLECTIVE_VERSION='<发布回执中的版本>'
mkdir -p "$HOME/clowder-collective/releases/$COLLECTIVE_VERSION"
npm install --prefix "$HOME/clowder-collective/releases/$COLLECTIVE_VERSION" \
  --save-exact --omit=dev --ignore-scripts --no-audit --no-fund \
  "@clowder-ai/collective-connector@$COLLECTIVE_VERSION"
"$HOME/clowder-collective/releases/$COLLECTIVE_VERSION/node_modules/.bin/clowder-collective-service" --help
```

`npm` 安装会选择目标 OS/CPU 的 sharp optional dependency。不要加 `--omit=optional`，也不要把 macOS 的
`node_modules` 复制到 Linux。需要离线安装时，使用同 OS/CPU 已验收的自包含归档，核对发布回执 SHA256 后
解到新 release 目录，以 `node package/dist/business/service/cli.js` 启动；归档已有完整生产依赖，不需源码仓。
离线归档与 npm 包有不同摘要，二者都必须在回执中注明。

创建独立数据目录，启动时始终沿用它。数据默认长期保留，没有 TTL。一个数据目录只运行一个 Service 进程。

```sh
umask 077
install -d -m 0700 "$HOME/.local/share/clowder-collective"
COLLECTIVE_SERVICE_HOST=127.0.0.1 \
COLLECTIVE_SERVICE_PORT=5201 \
COLLECTIVE_SERVICE_PUBLIC_URL=https://collective.example.com \
COLLECTIVE_SERVICE_DATA_DIR="$HOME/.local/share/clowder-collective" \
COLLECTIVE_SERVICE_ALLOWED_HOST_ORIGINS=http://localhost:3003,http://127.0.0.1:3003 \
COLLECTIVE_AUTH_PROVIDERS=passcode \
  "$HOME/clowder-collective/releases/$COLLECTIVE_VERSION/node_modules/.bin/clowder-collective-service"
```

`COLLECTIVE_SERVICE_ALLOWED_HOST_ORIGINS` 填成员浏览器实际打开 Café 的 origin。按逗号分隔逐项列出 scheme、主机和端口。
`localhost` 和 `127.0.0.1` 是不同来源。Service 自动允许自己的 canonical origin，成员仍通过各自口令登录并独立配对。
`COLLECTIVE_AUTH_PROVIDERS=passcode` 显式启用纯口令模式。原 GitHub 部署可沿用 `github` 配置与原有凭据。

启动输出一行 `collective-service-ready`，含 `url`、`listenUrl`、`serviceInstanceId`、`clientBuildId` 和
私有 `bootstrapLinkPath`，不把 bootstrap secret 输出到日志。保留实例 ID 和版本作为恢复核对基线。
`curl http://127.0.0.1:5201/api/health` 可在服务器探活，`/api/meta` 可核实例身份。
用 SIGTERM/SIGINT 停止并等待退出后再启动新版本。

## HTTPS 反向代理

使用 Caddy 或 Nginx 中的一种，把整个域名的根路径转给同一个 Service。让 Service 处理 CORS，代理保留原始
`Origin`、`Authorization` 和 Cookie。浏览器依赖同域名的相对资源路径和获准的 Café 嵌入来源。
使用自定义代理规则时，透传 `/collective-client/html-preview.html` 的 `Content-Security-Policy` 和
`Connection-Allowlist` 响应头，以保持 HTML 作品预览的隔离。

### Caddy

配置域名和 DNS 后，Caddy 可自动签发与续订证书。保留 Service 的 `Content-Type: text/event-stream`，Caddy 会及时转发
该类型的事件。SSE 路径沿用默认流式转发。 [Caddy 反向代理与流式响应文档](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#streaming)

```caddyfile
collective.example.com {
    reverse_proxy 127.0.0.1:5201
}
```

### Nginx

用服务器上该域名的证书和私钥替换示例路径。下面的配置保持 SSE 透传、传递 Service 的缓冲控制头，并允许应用已有的 50 MiB 普通附件大小上限。 [Nginx 反向代理指令文档](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_buffering)

```nginx
server {
    listen 80;
    server_name collective.example.com;
    return 308 https://collective.example.com$request_uri;
}

server {
    listen 443 ssl;
    server_name collective.example.com;
    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:5201;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_pass_header X-Accel-Buffering;
        proxy_read_timeout 3600s;
        client_max_body_size 50m;
    }
}
```

用 `caddy validate --config <Caddyfile 路径>` 或 `nginx -t` 检查所选配置。应用配置后，通过
`curl -fsS https://collective.example.com/api/health` 验证公网证书和健康状态，并对照内侧 `/api/meta` 的 `serviceInstanceId`。
登录后在浏览器网络面板查看 `/api/v1/events/stream`。请求应保持打开并立即收到首帧，群内新增消息应在请求仍打开时收到更新。

Service 按连接的 TCP 来源、账号或邀请码和全局预算限制口令请求。经过同一个反代的成员会共享来源预算，遇到 `429`
时稍后重试。代理日志保留请求元数据即可。口令、私有初始化链接、会话 Cookie 和端点凭据按各自权限保存。

## 让服务器持续运行

可用现有进程管理器管理上述命令。Linux 的 systemd user service 示例位于
[`deployment/collective.service`](deployment/collective.service)，环境文件示例在
[`deployment/collective.env.example`](deployment/collective.env.example)。复制前按服务器账户、Node 安装位置、
release 目录和 Café origin 修改，并写入上例的 canonical HTTPS 地址和口令模式。环境文件用 `0600`，
配置和凭据存放在专用账户私有目录。

```sh
mkdir -p "$HOME/.config/systemd/user" "$HOME/.config/clowder-collective"
# 将已修改的 collective.service 和 collective.env 分别放入上述目录
chmod 600 "$HOME/.config/clowder-collective/collective.env"
systemctl --user daemon-reload
systemctl --user enable --now collective.service
systemctl --user status collective.service
journalctl --user -u collective.service -n 30
```

由服务器管理员为专用账户启用 linger，例如 `loginctl enable-linger <服务账户>`，保障登出后 systemd user service 仍在运行。

## 成员的正常入口

1. 管理员在服务器私下读取 `bootstrapLinkPath`，用浏览器以顶层页面打开该链接，设置自己的账号名和独立口令。
   私有初始化链接只交给负责首次设置的管理员。
2. 管理员创建共同体后生成邀请。成员以顶层页面打开自己的邀请链接，使用各自的账号名与口令加入。
3. 每位成员在 Café 插件设置中选择 **Run mode → Connect to remote**，把 **Remote Service address** 设为
   `https://collective.example.com`。保存后停用再启用插件。
4. 打开 Café 的 **Collective** 入口，点击“带猫进来”，在本机确认名单后配对。成员各自持有独立端点凭据，
   服务器、登录和邀请使用同一个 HTTPS origin。

### 无域名时的 SSH 回环入口

首次部署前把 canonical URL 和所有成员的 **Remote Service address** 统一设为 `http://127.0.0.1:15201`。
Service 仍监听服务器 `127.0.0.1:5201`。每位成员在自己的电脑保持本地转发：

```sh
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:15201:127.0.0.1:5201 <SSH 别名或 user@server>
```

隧道中断后，用同一条命令恢复，再继续登录或配对。若 15201 已占用，为所有成员选同一个回环转发端口，
同步更新 canonical URL、SSH 命令与插件配置。已有登录、邀请、连接依赖稳定的 origin，地址迁移应作为独立变更验证。

## 普通附件与共享作品

普通聊天上传的图片、文件、音频由服务器 `attachments/` 保存，receipt 与原始摘要一起持久化。
发送者 Café 离线后，仍有权限的其他成员可以读取；撤权后拒绝读取，重试保留原回执。
私有暂存附件不会因“上传成功”变成全体可读，只有发布并满足当前权限才可读取。

共享 Works 继续使用原 Café 的 content owner 与原 revision，经既有 relay 读取、建议修改和采纳。
原 owner 离线时显示不可用，独立 Service 不另存作品原件，也不把附件复制成新的 Work。

家里的贴纸原图不随公开 npm 包分发。私有部署从获准的 Core checkout 导出匹配目录：

```sh
pnpm --filter @cat-cafe/shared build
node scripts/export-collective-stickers.mjs --output /absolute/private/stickers
scp -r /absolute/private/stickers <SSH别名>:~/.local/share/clowder-collective/
```

导出逐个校验现行 catalog 的字节长度和 SHA256，并生成 `manifest.json`。服务端默认读取数据目录下
`stickers/{memory,collaboration}`；可用 `COLLECTIVE_STICKER_DATA_DIR` 指定另一个私有目录。
没有提供相符原图时贴纸准备失败，不返回占位图；已上传的普通图片和文件不受影响。
备份时也包含这个目录；若放在数据目录外，需另备份。

## 升级、备份和恢复

升级前核对发布回执的 Host/Contract/SDK/Collective 兼容组合；每台 Café 和服务器消费这一组合。
先把新包装到另一个 release 目录，校验摘要并运行 `--help`，此时不要启动第二份 Service。

1. 停止 Service 并确认进程退出（systemd：`systemctl --user stop collective.service`）。
2. 整体备份数据目录和环境文件；不要在写入过程中单独复制 JSON 或附件目录。
   备份含成员、会话、端点凭据、口令校验记录、普通附件和未领取的管理员入口，按私有数据保管。
   使用 GitHub 登录的部署也应保管原有 OAuth 配置和凭据。
3. 修改 service unit 的可执行路径指向新 release，**数据目录和 canonical URL 保持原值**。
   使用 systemd 时先 `systemctl --user daemon-reload`，再 `systemctl --user start collective.service`，
   让已停止的服务按新 unit 启动；随后核 `systemctl --user status collective.service` 和日志。
4. 核对 `/api/meta` 的 `serviceInstanceId` 未变；重新打开两台 Café，原连接无需重新配对。
   查看一条旧消息、打开旧附件、验证一件原 owner 在线的共享作品，再发一条新消息。
5. 失败时先停新进程。保留失败目录供排查，将升级前备份解到新目录，配合原 release 启动；
   不把旧程序直接写到新版本已修改的数据上，也不同时运行原目录和恢复目录。

停机备份例子（部署路径已核对后执行）：

```sh
mkdir -p "$HOME/collective-backups"
umask 077
tar -czf "$HOME/collective-backups/service-before-upgrade.tgz" \
  -C "$HOME/.local/share" clowder-collective
```

停止当前进程后，将上述备份解到新目录（不要覆盖原目录）：

```sh
umask 077
mkdir -p "$HOME/collective-restores/before-upgrade"
tar -xzf "$HOME/collective-backups/service-before-upgrade.tgz" \
  -C "$HOME/collective-restores/before-upgrade"
```

在环境文件中将 `COLLECTIVE_SERVICE_DATA_DIR` 改为
`/home/<服务器账户>/collective-restores/before-upgrade/clowder-collective`，核对文件归属与私有权限。
将 unit 指向该备份对应的原 release，执行 `systemctl --user daemon-reload` 和
`systemctl --user start collective.service`；然后按上面的实例、旧消息、附件和原作品检查验收。
完整目录恢复应保留同一 Service 实例、provider 凭据、成员关系、事件与附件回执；不要手工替换实例 ID。
备份不是删除策略，升级和停用均不删除用户数据。

### alpha.25 邀请数据与回退

alpha.25 为邀请增加 `createdByHumanId` 和 `revokedAt`。alpha.24 / alpha.22 的严格读取器会拒绝
含这些字段的状态；将可执行路径改回旧 release 并不能完成回退。升级前保留完整停机备份，
并保留 alpha.25 包中的 `dist/business/service/invite-rollback.js`，回退期间仍需它处理离线副本。
这一模块只返回转换结果，不会停止 Service、写文件或更改部署。

需要保留升级后新消息、成员与邀请使用记录时，按以下顺序手动回退到 alpha.24：

1. 停止 alpha.25 并确认退出。完整备份当前数据目录、附件和环境文件；再复制到一个新的私有
   恢复目录（0700），以下转换只针对该副本，不覆盖原目录，也不恢复升级前的旧状态来冒充无损回退。
2. 从保留的 alpha.25 包导入 `prepareInviteRollback`，以副本的 `collective-service.json` 内容
   和精确目标 `0.1.0-alpha.24` 为参数。将返回的 `state` 写为副本中待核对的新状态文件；将
   `metadata` 单独存为 0600 私有文件，与备份一起长期保管，不能放进旧版状态 JSON。
   模块也接受已验证的 `0.1.0-alpha.22`；不接受 alpha.23 或任意其他版本。
3. 核对 Service 实例 ID、成员、消息、事件和附件记录连续。转换保留所有其他状态，只移出两项
   邀请元数据，并把已撤回且未使用的邀请标为已使用，使旧程序仍然拒绝它。有效未用邀请仍有效。
4. 在恢复目录保留原 JSON 副本，再将转换结果设为 `collective-service.json`，按上面的恢复流程
   指向原来的 alpha.24 release 和这个完整恢复目录。只启动一个 Service，canonical URL 保持原值。
   验证原会话和成员、旧消息与附件、撤回邀请仍被拒绝、有效邀请可接受，以及新消息可以保存。
5. 回到 alpha.25 前，停止旧进程并完整备份它的最新数据。将这一份最新状态与第 2 步保管的
   `metadata` 交给 `restoreInviteMetadata`，输出到另一个离线副本；不要拿回退前的整份 JSON
   覆盖旧版本运行期间的新消息或邀请消费记录。它会拒绝 Service/邀请身份或元数据冲突，
   并保留已使用标记，已撤回邀请不会因恢复而重新可用。回升后预览和重复撤回均应返回
   `revoked`，真正已使用的邀请仍返回 `used`。核对后按普通升级流程启动 alpha.25。

模块调用形状如下；调用方负责对已停止的完整副本安全读写，不能对运行中的数据执行：

```js
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const moduleUrl = pathToFileURL(resolve(alpha25PackageRoot,
  'dist/business/service/invite-rollback.js'));
const { prepareInviteRollback, restoreInviteMetadata } = await import(moduleUrl.href);
const prepared = prepareInviteRollback(currentOfflineState, '0.1.0-alpha.24');
// prepared.state → 旧版离线状态；prepared.metadata → 单独的私有元数据文件。
const restored = restoreInviteMetadata(latestOfflineStateAfterRollback, prepared.metadata);
// restored → 回到 alpha.25 的离线状态，保留旧版运行期间的变化。
```

若选择恢复升级前完整备份，应明确它不包含备份之后的写入；保留最新目录，先由数据 owner
决定如何处理新增记录。目录降版、`next` 标签和插件重新启用都不会自动执行以上转换。

## 故障与边界

| 看到的状态 | 处理 |
|---|---|
| 连不上远端 Service | HTTPS 核对 DNS、证书、反代和内侧 health。SSH 回环核对隧道进程及外侧端口 |
| 这个入口通往另一个 Service | 对照 `/api/meta` 的实例 ID、反代或隧道目标，以及 Service 启动使用的数据目录 |
| 待设置 / 未配对 | 打开远端 Client 完成本人登录和正常配对 |
| 已撤销 | 旧 endpoint 不会因重启复活；有权限的人须重新配对，获得新连接 |
| 已接受但客户端没收到回复 | 保留原连接和本地数据，恢复网络让同一个 operation 重试；不要手工删除 outbox |
| 普通附件可读、作品原件不可读 | 核作品所属 Café 是否在线；这是两条不同的保管链 |
| `sharp` 或 `ffprobe` 不可用 | 按服务器 OS/CPU 重新安装依赖或补齐媒体工具；不要复制另一平台的 native module |

跨机验收用两台位于不同网络的电脑分别打开同一个 HTTPS 域名，通过各自邀请和口令登录并配对。
观察跨机消息与审批、断网排队及恢复，再重启服务器核对实例 ID、历史和已配对端点。保存当次域名、
精确版本、SSE 与两端回执。
