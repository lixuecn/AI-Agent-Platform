FROM alpine:3.22
RUN apk add --no-cache iptables
COPY policy.sh /policy.sh
ENTRYPOINT ["sh","/policy.sh"]
