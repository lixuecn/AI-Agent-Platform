#!/bin/bash
# 仅用于临时 CI 项目。随机生成口令，绝不读取生产 .env。
set -euo pipefail
export POSTGRES_PASSWORD=$(openssl rand -hex 32) REDIS_PASSWORD=$(openssl rand -hex 32) RUNTIME_PASSWORD=$(openssl rand -hex 32)
export CREDENTIALS_MASTER_KEY=$(openssl rand -base64 32) WEB_BASE_URL=https://studio.example.com
export SMTP_URL=smtps://mail.example.com:465 SMTP_RELAY_IP=192.0.2.1 MAIL_FROM=ops@example.com
compose=(docker compose --env-file /dev/null -p "studio-ci-$$" -f infra/docker-compose.prod.yml)
trap '"${compose[@]}" down -v' EXIT
"${compose[@]}" config -q
"${compose[@]}" up -d --build --wait --wait-timeout 180
curl -fsS http://127.0.0.1:8080/api/v1/health
tmp=$(mktemp)
truncate -s 13M "$tmp"
test "$(curl -s -o /dev/null -w '%{http_code}' --data-binary "@$tmp" http://127.0.0.1:8080/api/v1/attachments)" = 413
rm "$tmp"
# 真实客户端地址（19 CR B-S01）：本机请求经 edge 网关进入，模拟外层入口带 X-Forwarded-For。
# 注册按 IP 每小时 10 次：A 用满后被限流；B 不受影响；左侧伪造地址无效（仍按最右侧的 A 计数）。
register(){ curl -s -o /dev/null -w '%{http_code}' -H "X-Forwarded-For: $1" -H 'Content-Type: application/json' \
  --data "{\"email\":\"$2@example.com\",\"password\":\"Ci-Passw0rd-$$\"}" http://127.0.0.1:8080/api/v1/auth/register; }
for i in $(seq 1 10); do test "$(register 198.51.100.10 "ci-a$i-$$")" = 201; done
test "$(register 198.51.100.10 "ci-a11-$$")" = 429
test "$(register 198.51.100.20 "ci-b1-$$")" = 201
test "$(register "203.0.113.5, 198.51.100.10" "ci-spoof-$$")" = 429

# 出站策略（19 CR B-I01）：连接失败本身不足以证明策略生效（目标没监听也会失败）。
# 私网目标（Nginx）三步：
#   1) 正向对照：同一私网、没有出站策略的临时容器能连上（目标确实在监听）；
#   2) 业务容器连不上；
#   3) 对应网络命名空间里该网段的 REJECT 规则计数增加（确实是策略拦截）。
# 元数据地址只做 2) 和 3)（19 CR R2-I01）：CI 主机上通常没有元数据服务，无法做正向对照。
#   这一项证明的是“发往 169.254.0.0/16 的连接在本命名空间被 REJECT 规则拦下”，不证明该地址原本可达；
#   在真实云主机上的可达性对照列入 D06 人工验收。
# 另以允许的 Redis 作为放行对照，证明命名空间网络本身可用。
api_image=$("${compose[@]}" images -q api | head -1)
private_net="studio-ci-$$_private"
connect_js='const [h,p]=process.argv.slice(1);const s=require("net").connect(+p,h);s.setTimeout(3000);s.on("connect",()=>{console.log("connected");process.exit(0)});s.on("timeout",()=>{console.log("timeout");process.exit(1)});s.on("error",e=>{console.log(e.code);process.exit(1)})'
# set -e 下 `! cmd` 不会在 cmd 成功时中止脚本，必须显式判断
must_fail(){ if "$@"; then echo "expected failure: $*" >&2; exit 1; fi; }
rejects(){ "${compose[@]}" exec -T "$1" iptables -L OUTPUT -v -n -x | awk -v net="$2" '$3=="REJECT" && $9==net {print $1; exit}'; }
for service in api worker; do
  guard="$service-net"
  "${compose[@]}" exec -T "$service" node -e "fetch('http://127.0.0.1:9090/metrics').then(async r=>{if(!r.ok||!(await r.text()).includes('studio_'))process.exit(1)})"
  "${compose[@]}" exec -T "$service" node -e "$connect_js" redis 6379
  docker run --rm --network "$private_net" "$api_image" node -e "$connect_js" nginx 8080
  before=$(rejects "$guard" 172.16.0.0/12)
  must_fail "${compose[@]}" exec -T "$service" node -e "$connect_js" nginx 8080
  test "$(rejects "$guard" 172.16.0.0/12)" -gt "$before"
  before=$(rejects "$guard" 169.254.0.0/16)
  must_fail "${compose[@]}" exec -T "$service" node -e "$connect_js" 169.254.169.254 80
  test "$(rejects "$guard" 169.254.0.0/16)" -gt "$before"
done
# 用同一 Nginx 镜像和延迟结束的测试上游，验证首条事件不会等响应结束才到达。
net=studio-sse-$$
docker network create --internal "$net" >/dev/null
cleanup(){
  docker rm -f "$net-web" "$net-api" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null
  "${compose[@]}" down -v
}
trap cleanup EXIT
api=$("${compose[@]}" images -q api | head -1)
web=$("${compose[@]}" images -q nginx | head -1)
docker run -d --name "$net-api" --network "$net" --network-alias api "$api" node -e '
require("http").createServer((req,res)=>{
 res.writeHead(200,{"Content-Type":"text/event-stream"});
 res.write("id: 1\ndata: start\n\n");
 setTimeout(()=>res.end("id: 2\ndata: done\n\n"),4000);
}).listen(3000)'
docker run -d --name "$net-web" --network "$net" "$web"
docker run --rm --network "$net" -e URL="http://$net-web:8080/api/v1/runs/probe/events" "$api" node -e '
(async()=>{
 for(let n=0;n<15;n++){
   const start=Date.now();
   const r=await fetch(process.env.URL,{signal:AbortSignal.timeout(6000)}).catch(()=>null);
   if(r?.ok){
     const {value}=await r.body.getReader().read();
     if(Date.now()-start>=2000 || !Buffer.from(value).toString().includes("data: start"))throw Error("SSE buffered");
     process.exit(0);
   }
   await new Promise(resolve=>setTimeout(resolve,500));
 }
 process.exit(1);
})()'
