# Nick the Bin — static site + self-hosted GoAccess traffic dashboard.
FROM nginx:alpine

# GoAccess and Alpine's Node LTS package for the isolated answers adapter.
RUN apk add --no-cache goaccess nodejs

RUN rm -rf /usr/share/nginx/html/*
COPY index.html 404.html /usr/share/nginx/html/
COPY src/ /usr/share/nginx/html/src/
COPY blog/ /usr/share/nginx/html/blog/
COPY es/ /usr/share/nginx/html/es/
COPY fr/ /usr/share/nginx/html/fr/
COPY it/ /usr/share/nginx/html/it/
COPY pt/ /usr/share/nginx/html/pt/
COPY og.png robots.txt sitemap.xml /usr/share/nginx/html/
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY entrypoint.sh /entrypoint.sh
COPY autoseo/server.mjs /opt/autoseo/server.mjs

RUN chmod +x /entrypoint.sh \
 && mkdir -p /usr/share/nginx/html/goaccess /data

# persistent storage for the access log (Coolify keeps this across redeploys)
VOLUME /data

EXPOSE 80 3000
CMD ["/entrypoint.sh"]
