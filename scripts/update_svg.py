import base64

with open('client/public/icon-512.png', 'rb') as f:
    b64 = base64.b64encode(f.read()).decode('ascii')

svg_content = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <rect width="512" height="512" rx="84" fill="#010109" />
  <image href="data:image/png;base64,{b64}" width="512" height="512" />
</svg>
'''

with open('client/public/favicon.svg', 'w', encoding='utf-8') as f:
    f.write(svg_content)

print("favicon.svg successfully updated!")
