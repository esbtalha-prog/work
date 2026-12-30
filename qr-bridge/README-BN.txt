Tuff Decor QR Bridge — inbox-এর ভিতরেই WhatsApp QR connect
============================================================

এটা একটা ছোট program যেটা WhatsApp Web-এর মতো linked device হয়ে
সবসময় চালু host-এ থাকে। Inbox-এর Connect tab-এ QR code দেখাবে —
phone দিয়ে একবার scan করলেই WhatsApp connect হয়ে যাবে, আগের
chat preview, customer-এর নাম আর profile ছবি inbox-এ চলে আসবে,
আর inbox থেকে reply আসল WhatsApp নম্বর থেকেই যাবে।
WhatsApp Web আলাদা করে খুলতে হবে না।

কোথায় চালাবেন
--------------
Bridge-টা সবসময় চালু থাকতে হবে, তাই online host-এ চালান
(Railway সবচেয়ে সহজ)। নিজের PC-তেও চলবে, তবে PC বন্ধ হলে
WhatsApp disconnect থাকবে, আবার চালু হলেই নিজে নিজে connect হবে।

Railway-তে চালানোর নিয়ম
-------------------------
1. Railway-তে New Project > Deploy from GitHub repo (বা এই folder
   upload) — root directory হিসেবে qr-bridge folder দিন।
2. Start command: npm start (package.json-এই আছে)
3. Variables-এ বসান:
   BRIDGE_SECRET = নিজের গোপন কোড (লম্বা random লেখা)
   INBOX_KIND = netlify
   INBOX_URL = https://আপনার-site.netlify.app/.netlify/functions/api
   AUTH_DIR = /data/auth
4. Volume যোগ করে mount path /data দিন — নাহলে প্রতিবার restart-এ
   আবার QR scan করতে হবে।
5. Settings > Networking > Generate Domain — যে https URL পাবেন
   সেটাই bridge URL।
6. Inbox-এর Connect tab-এ bridge URL আর একই secret বসিয়ে Save
   করুন। Save হলেই ওই জায়গায় QR code আসবে।
7. Phone-এ WhatsApp > Linked devices > Link a device দিয়ে QR
   scan করুন। Connected দেখালে শেষ — এখন WhatsApp tab থেকে
   সরাসরি message পাঠানো যাবে।

PC-তে চালালে
-------------
1. Node.js 18+ install করুন (nodejs.org)।
2. এই folder-এ terminal খুলে: npm install
3. Environment বসিয়ে চালান:
   BRIDGE_SECRET=গোপন-কোড INBOX_KIND=netlify INBOX_URL=https://আপনার-site.netlify.app/.netlify/functions/api npm start
4. Bridge URL বাইরে থেকে পৌঁছাতে Cloudflare Tunnel লাগবে:
   cloudflared tunnel --url http://localhost:3000
   যে https URL পাবেন সেটা Connect tab-এ বসান।

সাবধান
------
- Official API নম্বর delete করার পর একই নম্বর QR দিয়ে pair করা
  যায় — phone-এর WhatsApp app-ও চলবে, inbox-ও চলবে।
- এটা linked-device পথ (official API না)। Spam/বাল্ক মেসেজ পাঠালে
  WhatsApp নম্বর restrict/ban করতে পারে। Normal customer reply-তে
  সমস্যা হয় না বললেই চলে, তবু ঝুঁকিটা জেনে ব্যবহার করুন।
- BRIDGE_SECRET কাউকে দেবেন না — এটা দিয়েই bridge থেকে মেসেজ
  পাঠানো যায়।
- Disconnect করতে চাইলে inbox Connect tab-এর Disconnect বাটন,
  অথবা phone-এ Linked devices থেকে logout করুন।
