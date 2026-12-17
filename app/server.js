const express = require('express');
const http = require('http');
const os = require('os');
const WebSocket = require('ws');
const chokidar = require('chokidar');
const sharp = require('sharp');
const PDFDocument = require('pdfkit');
const { print } = require('pdf-to-printer');
const QRCode = require('qrcode');
const { google } = require('googleapis');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = 3000;
const BASE_DIR = path.resolve(__dirname, '..');
const CAPTURE_DIR = path.join(BASE_DIR, 'captures');
const PRINT_DIR = path.join(BASE_DIR, 'print_queue');
const PUBLIC_DIR = path.join(__dirname, 'public');
const OUTPUT_DIR = path.join(PUBLIC_DIR, 'results');
const LOGO_DARK_PATH = path.join(PUBLIC_DIR, 'logo-hitam.png');
const DIGICAM_URL = 'http://127.0.0.1:5513';
const CANON_PRINTER_NAME = '';

[CAPTURE_DIR, PRINT_DIR, OUTPUT_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

app.use(express.json({ limit: '50mb' }));
app.use(express.static(PUBLIC_DIR));

// ==================== KONFIGURASI GOOGLE DRIVE ====================
const hasDriveCreds = Boolean(
  process.env.GDRIVE_CLIENT_ID &&
  process.env.GDRIVE_CLIENT_SECRET &&
  process.env.GDRIVE_REFRESH_TOKEN
);

let driveClient = null;
let cachedRootFolderId = null;

if (hasDriveCreds) {
  const oauth2Client = new google.auth.OAuth2(
    process.env.GDRIVE_CLIENT_ID,
    process.env.GDRIVE_CLIENT_SECRET,
    'https://developers.google.com/oauthplayground'
  );
  oauth2Client.setCredentials({ refresh_token: process.env.GDRIVE_REFRESH_TOKEN });
  driveClient = google.drive({ version: 'v3', auth: oauth2Client });
}

async function getOrCreateRootFolder() {
  if (cachedRootFolderId) return cachedRootFolderId;
  const folderName = process.env.GDRIVE_ROOT_FOLDER_NAME || 'Rewind_Stories_Booth';

  const search = await driveClient.files.list({
    q: `name='${folderName}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    fields: 'files(id, name)',
    spaces: 'drive'
  });

  if (search.data.files && search.data.files.length > 0) {
    cachedRootFolderId = search.data.files[0].id;
    return cachedRootFolderId;
  }

  const created = await driveClient.files.create({
    requestBody: {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder'
    },
    fields: 'id'
  });

  cachedRootFolderId = created.data.id;
  return cachedRootFolderId;
}

async function createDriveSessionFolder(sessionId) {
  const parentId = await getOrCreateRootFolder();
  const folder = await driveClient.files.create({
    requestBody: {
      name: sessionId,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId]
    },
    fields: 'id, webViewLink'
  });

  await driveClient.permissions.create({
    fileId: folder.data.id,
    requestBody: { role: 'reader', type: 'anyone' }
  });

  return {
    folderId: folder.data.id,
    folderUrl: folder.data.webViewLink || `https://drive.google.com/drive/folders/${folder.data.id}`
  };
}

async function uploadSessionPhotosToDrive(folderId, photoPaths) {
  for (let i = 0; i < photoPaths.length; i++) {
    const filePath = photoPaths[i];
    await driveClient.files.create({
      requestBody: {
        name: `RewindStories_Pose_${i + 1}.jpg`,
        parents: [folderId]
      },
      media: {
        mimeType: 'image/jpeg',
        body: fs.createReadStream(filePath)
      },
      fields: 'id'
    });
  }
  console.log(`[GDRIVE] 3 foto berhasil di-upload ke folder ID: ${folderId}`);
}
// ===================================================================

function broadcast(payload) {
  const msg = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}

function getLocalIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

app.get('/api/ping', (req, res) => {
  res.json({ ok: true, gdriveEnabled: hasDriveCreds });
});

// Fallback Galeri Lokal (dipakai otomatis jika internet venue mati)
app.get('/softfile/:sessionId', (req, res) => {
  const sessionId = req.params.sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
  const sessionDir = path.join(OUTPUT_DIR, sessionId);

  if (!fs.existsSync(sessionDir)) {
    return res.status(404).send('<h2>Sesi foto tidak ditemukan.</h2>');
  }

  const files = fs.readdirSync(sessionDir).filter((f) => f.endsWith('.jpg') && f.startsWith('foto-'));
  const cardsHtml = files
    .map((file, i) => {
      const label = `Foto Pose ${i + 1}`;
      const fileUrl = `/results/${sessionId}/${file}`;
      return `
        <div class="card">
          <img src="${fileUrl}" alt="${label}" />
          <div class="card-footer">
            <span>${label}</span>
            <a href="${fileUrl}" download="${file}" class="dl-btn">Download</a>
          </div>
        </div>
      `;
    })
    .join('');

  res.send(`
    <!DOCTYPE html>
    <html lang="id">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Soft File • Rewind Stories</title>
      <style>
        body { background: #031C16; color: #F9E9DD; font-family: system-ui, sans-serif; margin: 0; padding: 20px; text-align: center; }
        .logo { width: 180px; margin: 10px auto 6px; display: block; }
        h2 { font-size: 22px; margin-bottom: 6px; }
        p { color: #F4D2AF; font-size: 14px; margin-bottom: 22px; }
        .grid { display: flex; flex-direction: column; gap: 18px; max-width: 440px; margin: 0 auto; }
        .card { background: #F9E9DD; color: #031C16; border-radius: 16px; overflow: hidden; border: 3px solid #774606; }
        .card img { width: 100%; display: block; }
        .card-footer { padding: 12px 16px; display: flex; justify-content: space-between; align-items: center; font-weight: 800; }
        .dl-btn { background: #774606; color: #F9E9DD; text-decoration: none; padding: 8px 18px; border-radius: 10px; font-size: 14px; }
      </style>
    </head>
    <body>
      <img src="/logo-putih.png" class="logo" onerror="this.style.display='none'" />
      <h2>Your Soft Files</h2>
      <p>Simpan seluruh hasil foto sesi kamu di bawah ini</p>
      <div class="grid">${cardsHtml}</div>
    </body>
    </html>
  `);
});

let simViewfinderBuffer = null;
async function getSimViewfinder() {
  if (!simViewfinderBuffer) {
    const svg = Buffer.from(`
      <svg width="960" height="640" xmlns="http://www.w3.org/2000/svg">
        <rect width="960" height="640" fill="#07261e"/>
        <line x1="320" y1="0" x2="320" y2="640" stroke="#F4D2AF" stroke-opacity="0.25" stroke-width="2"/>
        <line x1="640" y1="0" x2="640" y2="640" stroke="#F4D2AF" stroke-opacity="0.25" stroke-width="2"/>
        <line x1="0" y1="213" x2="960" y2="213" stroke="#F4D2AF" stroke-opacity="0.25" stroke-width="2"/>
        <line x1="0" y1="426" x2="960" y2="426" stroke="#F4D2AF" stroke-opacity="0.25" stroke-width="2"/>
        <circle cx="480" cy="320" r="24" fill="none" stroke="#F9E9DD" stroke-width="3"/>
      </svg>
    `);
    simViewfinderBuffer = await sharp(svg).jpeg({ quality: 82 }).toBuffer();
  }
  return simViewfinderBuffer;
}

async function createSimulatedPhoto(slotIdx) {
  const palette = ['#774606', '#0d3b2e', '#8f560c'];
  const bg = palette[slotIdx % palette.length];
  const timeStr = new Date().toLocaleTimeString('id-ID');

  const svg = Buffer.from(`
    <svg width="1200" height="1600" xmlns="http://www.w3.org/2000/svg">
      <rect width="1200" height="1600" fill="${bg}"/>
      <text x="600" y="760" font-family="Arial, sans-serif" font-size="84" font-weight="bold" fill="#F9E9DD" text-anchor="middle">
        POSE ${slotIdx + 1}
      </text>
      <text x="600" y="845" font-family="Arial, sans-serif" font-size="34" fill="#F4D2AF" text-anchor="middle">
        REWIND STORIES • ${timeStr}
      </text>
    </svg>
  `);

  const simFile = path.join(CAPTURE_DIR, `sim-pose${slotIdx + 1}-${Date.now()}.jpg`);
  await sharp(svg).jpeg({ quality: 92 }).toFile(simFile);
}

app.get('/liveview', async (req, res) => {
  try {
    const response = await fetch(`${DIGICAM_URL}/liveview.jpg`, { signal: AbortSignal.timeout(700) });
    if (!response.ok) throw new Error('No liveview');
    const buffer = Buffer.from(await response.arrayBuffer());
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.send(buffer);
  } catch {
    const simBuf = await getSimViewfinder();
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.send(simBuf);
  }
});

let pendingSlotIndex = 0;
let currentSessionId = null;
let currentSessionFiles = [];
let lastPdfPath = null;
const handledWebcamFiles = new Set();

const watcher = chokidar.watch(CAPTURE_DIR, {
  ignored: /(^|[\/\\])\../,
  ignoreInitial: true,
  persistent: true,
  awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 80 }
});

watcher.on('add', async (filePath) => {
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== '.jpg' && ext !== '.jpeg') return;

  const filename = path.basename(filePath);
  if (handledWebcamFiles.has(filename)) {
    handledWebcamFiles.delete(filename);
    return;
  }

  console.log(`[CAPTURE DSLR/SIM] Foto masuk Slot ${pendingSlotIndex + 1}:`, filename);
  try {
    const thumbBuffer = await sharp(filePath).resize(800).jpeg({ quality: 85 }).toBuffer();
    broadcast({
      type: 'PHOTO_CAPTURED',
      slotIndex: pendingSlotIndex,
      filename,
      previewBase64: `data:image/jpeg;base64,${thumbBuffer.toString('base64')}`
    });
  } catch (err) {
    console.error('[WATCHER ERROR]', err.message);
  }
});

function build4RPdf(imageBuffer, pdfPath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [288, 432], margin: 0 });
    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);
    doc.image(imageBuffer, 0, 0, { width: 288, height: 432 });
    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
}

async function renderSingle4RPhoto(sourceFilename, output4RPath) {
  const width = 1200;
  const height = 1800;
  const margin = 60;
  const photoW = width - margin * 2;
  const photoH = 1480;

  const fullPhotoPath = path.join(CAPTURE_DIR, sourceFilename);
  const resizedPhoto = await sharp(fullPhotoPath)
    .resize(photoW, photoH, { fit: 'cover' })
    .toBuffer();

  const layers = [{ input: resizedPhoto, top: margin, left: margin }];

  if (fs.existsSync(LOGO_DARK_PATH)) {
    try {
      const logoBuffer = await sharp(LOGO_DARK_PATH)
        .resize({ width: 320, height: 150, fit: 'inside' })
        .toBuffer();
      const meta = await sharp(logoBuffer).metadata();
      const leftPos = Math.round((width - meta.width) / 2);
      const topPos = margin + photoH + Math.round((height - (margin + photoH) - meta.height) / 2);
      layers.push({ input: logoBuffer, top: topPos, left: leftPos });
    } catch (e) {
      console.warn('[LOGO WARN]', e.message);
    }
  }

  const final4RBuffer = await sharp({
    create: { width, height, channels: 3, background: { r: 249, g: 233, b: 221 } }
  })
    .composite(layers)
    .jpeg({ quality: 95 })
    .toBuffer();

  await fs.promises.writeFile(output4RPath, final4RBuffer);

  const pdfPath = path.join(PRINT_DIR, `print-4r-${Date.now()}.pdf`);
  await build4RPdf(final4RBuffer, pdfPath);
  lastPdfPath = pdfPath;
}

async function sendToCanonPrinter(pdfPath) {
  if (!pdfPath || !fs.existsSync(pdfPath)) {
    return { ok: false, message: 'File PDF 4R belum siap' };
  }

  try {
    const options = CANON_PRINTER_NAME ? { printer: CANON_PRINTER_NAME } : {};
    await print(pdfPath, options);
    return { ok: true, message: 'Berhasil Dicetak (4R)!' };
  } catch {
    console.log('[SIMULASI PRINT] File PDF 4R tersimpan di:', pdfPath);
    return { ok: true, message: 'PDF 4R Siap (Mode Simulasi)' };
  }
}

app.post('/api/upload-photo', async (req, res) => {
  try {
    const { slotIndex, filename, imageBase64 } = req.body;
    const safeName = (filename || `webcam-pose${(slotIndex ?? 0) + 1}-${Date.now()}.jpg`).replace(/[^a-zA-Z0-9_.-]/g, '');
    const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, '');
    const filePath = path.join(CAPTURE_DIR, safeName);

    handledWebcamFiles.add(safeName);
    await fs.promises.writeFile(filePath, Buffer.from(base64Data, 'base64'));
    console.log(`[WEBCAM] Tersimpan Slot ${(slotIndex ?? 0) + 1}:`, safeName);

    res.json({ ok: true, filename: safeName });
  } catch (err) {
    console.error('[UPLOAD ERROR]', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/finalize', async (req, res) => {
  try {
    const { files, images } = req.body;
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const sessionId = `Rewind_${stamp}`;
    const sessionDir = path.join(OUTPUT_DIR, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    const savedFilenames = [];
    const savedLocalPaths = [];
    const photoUrls = [];

    for (let i = 0; i < 3; i++) {
      const safeName = (files[i] || `webcam-pose${i + 1}-${Date.now()}.jpg`).replace(/[^a-zA-Z0-9_.-]/g, '');
      const src = path.join(CAPTURE_DIR, safeName);

      if (!fs.existsSync(src)) {
        if (images && images[i]) {
          handledWebcamFiles.add(safeName);
          const base64Data = images[i].replace(/^data:image\/\w+;base64,/, '');
          await fs.promises.writeFile(src, Buffer.from(base64Data, 'base64'));
        } else {
          throw new Error(`File foto ${i + 1} tidak ditemukan di server.`);
        }
      }

      savedFilenames.push(safeName);
      const destName = `foto-${i + 1}.jpg`;
      const destPath = path.join(sessionDir, destName);
      await sharp(src).jpeg({ quality: 95 }).toFile(destPath);
      savedLocalPaths.push(destPath);
      photoUrls.push(`/results/${sessionId}/${destName}`);
    }

    currentSessionId = sessionId;
    currentSessionFiles = savedFilenames;

    const printPreviewName = 'cetak-4r.jpg';
    const printPreviewPath = path.join(sessionDir, printPreviewName);
    await renderSingle4RPhoto(savedFilenames[0], printPreviewPath);

    // Default link lokal sebagai cadangan
    const localIp = getLocalIp();
    let finalShareUrl = `http://${localIp}:${PORT}/softfile/${sessionId}`;
    let storageMode = 'LOKAL';

    // Jika Google Drive aktif & internet nyambung, buat folder Google Drive instan
    if (driveClient) {
      try {
        const { folderId, folderUrl } = await createDriveSessionFolder(sessionId);
        finalShareUrl = folderUrl;
        storageMode = 'GDRIVE';

        // Upload 3 foto berjalan di background agar tamu tidak lama menunggu QR Code
        uploadSessionPhotosToDrive(folderId, savedLocalPaths).catch((err) => {
          console.error('[GDRIVE UPLOAD ERROR]', err.message);
        });
      } catch (driveErr) {
        console.warn('[GDRIVE FALLBACK KE LOKAL]', driveErr.message);
      }
    }

    const qrDataUrl = await QRCode.toDataURL(finalShareUrl, {
      width: 260,
      margin: 1,
      color: { dark: '#031C16', light: '#F9E9DD' }
    });

    console.log(`[SESSION READY] ${sessionId} (${storageMode}) -> ${finalShareUrl}`);
    res.json({
      ok: true,
      storageMode,
      printPreviewUrl: `/results/${sessionId}/${printPreviewName}?t=${Date.now()}`,
      photoUrls,
      qrDataUrl,
      galleryUrl: finalShareUrl
    });
  } catch (err) {
    console.error('[FINALIZE ERROR]', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/select-print', async (req, res) => {
  try {
    const idx = req.body.photoIndex ?? 0;
    if (currentSessionId && currentSessionFiles[idx]) {
      const printPreviewName = 'cetak-4r.jpg';
      const printPreviewPath = path.join(OUTPUT_DIR, currentSessionId, printPreviewName);
      await renderSingle4RPhoto(currentSessionFiles[idx], printPreviewPath);
      return res.json({
        ok: true,
        printPreviewUrl: `/results/${currentSessionId}/${printPreviewName}?t=${Date.now()}`
      });
    }
    res.status(400).json({ ok: false, error: 'Sesi cetak tidak ditemukan' });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/print', async (req, res) => {
  const result = await sendToCanonPrinter(lastPdfPath);
  res.json(result);
});

app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, error: `Endpoint API tidak ditemukan: ${req.originalUrl}` });
});

app.use((err, req, res, next) => {
  console.error('[SERVER ERROR]', err.message);
  res.status(500).json({ ok: false, error: err.message });
});

wss.on('connection', (ws) => {
  console.log('[UI] Layar Photobooth terhubung.');

  ws.on('message', async (raw) => {
    try {
      const data = JSON.parse(raw);

      if (data.type === 'TRIGGER_SHUTTER') {
        pendingSlotIndex = data.slotIndex ?? 0;
        try {
          await fetch(`${DIGICAM_URL}/?CMD=Capture`, { signal: AbortSignal.timeout(900) });
        } catch {
          await createSimulatedPhoto(pendingSlotIndex);
        }
      }

      if (data.type === 'PRINT_NOW') {
        const result = await sendToCanonPrinter(lastPdfPath);
        ws.send(JSON.stringify({
          type: 'PRINT_STATUS',
          status: result.ok ? 'done' : 'error',
          message: result.message
        }));
      }
    } catch (err) {
      console.error('[WS ERROR]', err.message);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIp();
  console.log('=====================================================');
  console.log('REWIND STORIES PHOTOBOOTH READY');
  console.log(`Mode Soft File    : ${hasDriveCreds ? 'GOOGLE DRIVE (photobooth.rewinds@gmail.com)' : 'LOKAL (.env belum diisi)'}`);
  console.log(`Buka di Laptop MSI: http://localhost:${PORT}`);
  console.log(`Buka di iPad nanti: http://${ip}:${PORT}`);
  console.log('=====================================================');
});