#!/bin/sh
# 仅在独立容器的网络命名空间执行。业务进程无 NET_ADMIN。
set -eu
iptables -P OUTPUT DROP
iptables -F OUTPUT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -d 172.29.19.2 -p tcp --dport 5432 -j ACCEPT
iptables -A OUTPUT -d 172.29.19.3 -p tcp --dport 6379 -j ACCEPT
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/4 240.0.0.0/4; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
iptables -A OUTPUT -p tcp --dport 443 -j ACCEPT
if [ -n "${SMTP_RELAY_IP:-}" ]; then
  iptables -A OUTPUT -p tcp -d "$SMTP_RELAY_IP/32" --dport 465 -j ACCEPT
fi
iptables -A OUTPUT -j REJECT
touch /run/ready
exec sleep infinity
