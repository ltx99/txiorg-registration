#!/bin/sh
# Tags config.js, app.js and styles.css in the HTML with a version so browsers
# load the new copy right after a change. Run before committing.
v=$(date +%Y%m%d%H%M)
for f in index.html register.html 404.html thank-you.html; do
  sed -i.bak -E "s#(config\.js|assets/app\.js|assets/styles\.css)(\?v=[0-9]+)?\"#\1?v=$v\"#g" "$f" && rm -f "$f.bak"
done
echo "version $v"
