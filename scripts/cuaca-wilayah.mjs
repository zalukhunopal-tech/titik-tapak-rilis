// Prakiraan cuaca per wilayah untuk aplikasi Titik Tapak.
//
// Dijalankan dua kali per jam oleh .github/workflows/cuaca-wilayah.yml (repo publik: menit Actions gratis), tetapi
// tiap wilayah hanya diambil bila berkasnya sudah lebih tua dari selang wilayah itu (setiapJam). Hasilnya satu
// berkas JSON per wilayah yang dibaca semua HP, jadi jumlah akun tidak menambah permintaan ke layanan cuaca.
//
// Jatah Open-Meteo gratis (non-komersial) dihitung per aplikasi dan per IP: 10.000 panggilan per hari, 5.000 per
// jam, 600 per menit; satu titik = satu panggilan. Selang tiap wilayah dipilih supaya jumlah hariannya tetap di
// bawah 9.000 (lihat panggilanPerHari dan ujinya), sehingga jadwal ini memakai jatah dengan wajar.
//
// Sumber utama Open-Meteo; bila menolak (mis. kode 429) dipakai MET Norway (Locationforecast 2.0, CC BY 4.0),
// yang meminta User-Agent berisi nama aplikasi dan alamat kontak (di sini alamat repo ini).
//
// Format keluaran sama dengan kisi yang disimpan aplikasi (src/lib/kuotaCuaca.ts: kemasGrid/bukaGrid).

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// setiapJam: selang pengambilan. Prakiraan model global (ECMWF, GFS) di Indonesia diperbarui tiap 6 jam dan berkas
// berisi 72 jam, jadi selang ini tidak membuat cuaca di aplikasi basi.
export const WILAYAH = [
  // Kalimantan Utara: Krayan, Malinau, Bulungan, Tarakan, Nunukan dan sekitarnya (rapat)
  { id: "kaltara", nama: "Kalimantan Utara", utara: 4.75, selatan: 1.0, barat: 114.5, timur: 118.25, langkah: 0.25, setiapJam: 3 },
  // Seluruh Kalimantan (lebih renggang), untuk peta yang diperkecil atau lokasi di luar Kaltara
  { id: "kalimantan", nama: "Kalimantan", utara: 7.5, selatan: -4.5, barat: 108.5, timur: 119.5, langkah: 0.5, setiapJam: 6 },
  // Sumatera (lebih renggang)
  { id: "sumatera", nama: "Sumatera", utara: 6.0, selatan: -6.0, barat: 95.0, timur: 106.0, langkah: 0.5, setiapJam: 6 },
  // Seluruh Indonesia (renggang, 1 derajat): cadangan, dipakai aplikasi hanya bila permintaan langsung ke
  // Open-Meteo dari HP ditolak atau gagal, supaya peta tetap berisi cuaca di mana pun
  {
    id: "indonesia",
    nama: "Indonesia",
    utara: 6.5,
    selatan: -11.5,
    barat: 94.5,
    timur: 141.5,
    langkah: 1,
    setiapJam: 12,
    cadangan: true
  }
];

/** Titik per permintaan Open-Meteo (alamat tetap pendek) dan jeda antar-permintaan: paling banyak ~480 per menit */
export const TITIK_PER_PERMINTAAN = 240;
const JEDA_ANTAR_PERMINTAAN_MS = 30_000;
/** Berkas dianggap perlu diperbarui sedikit lebih awal dari selangnya, karena jadwal GitHub tidak tepat waktu */
const KELONGGARAN_MS = 20 * 60_000;

/** Perkiraan panggilan Open-Meteo per hari bila semua wilayah diambil tepat pada selangnya */
export function panggilanPerHari(daftar = WILAYAH) {
  return daftar.reduce((n, w) => n + titikWilayah(w).titik.length * Math.ceil(24 / w.setiapJam), 0);
}

/** True bila berkas wilayah ini perlu diambil lagi (belum ada, atau lebih tua dari selangnya) */
export function perluDiambil(w, diambilPada, sekarangMs) {
  if (!Number.isFinite(diambilPada)) return true;
  return sekarangMs - diambilPada >= w.setiapJam * 3_600_000 - KELONGGARAN_MS;
}

export const JUMLAH_JAM = 72;
const USER_AGENT = "TitikTapak/1.0 (+https://github.com/zalukhunopal-tech/titik-tapak-rilis)";

export function titikWilayah(w) {
  const kolom = Math.round((w.timur - w.barat) / w.langkah) + 1;
  const baris = Math.round((w.utara - w.selatan) / w.langkah) + 1;
  const titik = [];
  for (let r = 0; r < baris; r++) {
    for (let c = 0; c < kolom; c++) {
      titik.push({ lat: +(w.utara - r * w.langkah).toFixed(4), lng: +(w.barat + c * w.langkah).toFixed(4) });
    }
  }
  return { kolom, baris, titik };
}

const bulat = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0);

/** Arah datang angin + kecepatan (m/dtk) -> komponen u (ke timur) dan v (ke utara) */
export function komponenAngin(kecepatan, dariDerajat) {
  const rad = (dariDerajat * Math.PI) / 180;
  return { u: -kecepatan * Math.sin(rad), v: -kecepatan * Math.cos(rad) };
}

/** Jam-jam keluaran: mulai jam penuh sekarang (UTC), sebanyak JUMLAH_JAM */
export function jamKeluaran(sekarangMs) {
  const awal = Math.floor(sekarangMs / 3_600_000) * 3_600_000;
  return Array.from({ length: JUMLAH_JAM }, (_, i) => awal + i * 3_600_000);
}

/** Susun kisi dari nilai per titik: nilai(i, waktuMs) -> {suhu, hujan, awan, kecepatan, arah} atau null */
export function susunKisi(w, kolom, baris, n, waktu, nilai, sekarangMs) {
  const kosong = () => waktu.map(() => new Array(n).fill(0));
  const suhu = kosong();
  const hujan = kosong();
  const awan = kosong();
  const anginU = kosong();
  const anginV = kosong();
  for (let i = 0; i < n; i++) {
    let terakhir = null;
    waktu.forEach((t, j) => {
      const x = nilai(i, t) ?? terakhir;
      if (!x) return;
      terakhir = x;
      const { u, v } = komponenAngin(x.kecepatan, x.arah);
      suhu[j][i] = bulat(x.suhu);
      hujan[j][i] = bulat(Math.max(0, x.hujan));
      awan[j][i] = bulat(Math.min(100, Math.max(0, x.awan)));
      anginU[j][i] = bulat(u);
      anginV[j][i] = bulat(v);
    });
  }
  return {
    id: w.id,
    nama: w.nama,
    batas: { utara: w.utara, selatan: w.selatan, barat: w.barat, timur: w.timur },
    kolom,
    baris,
    waktu,
    diambilPada: sekarangMs,
    suhu,
    hujan,
    awan,
    anginU,
    anginV
  };
}

/* ---------- Open-Meteo ---------- */

export function urlOpenMeteo(titik) {
  const p = new URLSearchParams({
    latitude: titik.map((t) => t.lat).join(","),
    longitude: titik.map((t) => t.lng).join(","),
    hourly: "temperature_2m,precipitation,cloud_cover,wind_speed_10m,wind_direction_10m",
    wind_speed_unit: "ms",
    timezone: "GMT",
    forecast_days: "4"
  });
  return `https://api.open-meteo.com/v1/forecast?${p}`;
}

export function uraiOpenMeteo(json, n) {
  const daftar = Array.isArray(json) ? json : [json];
  if (daftar.length !== n) throw new Error(`Open-Meteo: ${daftar.length} lokasi, diharapkan ${n}`);
  return daftar.map((lok) => {
    const h = lok.hourly ?? {};
    const peta = new Map();
    (h.time ?? []).forEach((t, j) => {
      peta.set(Date.parse(`${t}Z`), {
        suhu: h.temperature_2m?.[j],
        hujan: h.precipitation?.[j] ?? 0,
        awan: h.cloud_cover?.[j] ?? 0,
        kecepatan: h.wind_speed_10m?.[j] ?? 0,
        arah: h.wind_direction_10m?.[j] ?? 0
      });
    });
    return peta;
  });
}

async function ambilOpenMeteo(titik, ambil, jedaMs, sebelum) {
  const hasil = [];
  for (let i = 0; i < titik.length; i += TITIK_PER_PERMINTAAN) {
    await sebelum(jedaMs);
    const bagian = titik.slice(i, i + TITIK_PER_PERMINTAAN);
    const res = await ambil(urlOpenMeteo(bagian), { headers: { "User-Agent": USER_AGENT } });
    if (!res.ok) throw new Error(`Open-Meteo menolak (${res.status}): ${(await res.text()).slice(0, 200)}`);
    hasil.push(...uraiOpenMeteo(await res.json(), bagian.length));
  }
  return hasil;
}

/* ---------- MET Norway ---------- */

export function uraiMetNorway(json) {
  const peta = new Map();
  for (const s of json?.properties?.timeseries ?? []) {
    const d = s.data?.instant?.details ?? {};
    const satuJam = s.data?.next_1_hours?.details?.precipitation_amount;
    const enamJam = s.data?.next_6_hours?.details?.precipitation_amount;
    peta.set(Date.parse(s.time), {
      suhu: d.air_temperature,
      hujan: typeof satuJam === "number" ? satuJam : typeof enamJam === "number" ? enamJam / 6 : 0,
      awan: d.cloud_area_fraction ?? 0,
      kecepatan: d.wind_speed ?? 0,
      arah: d.wind_from_direction ?? 0
    });
  }
  return peta;
}

const jeda = (ms) => new Promise((r) => setTimeout(r, ms));

async function ambilMetNorway(titik, ambil, jedaMs = 120) {
  const hasil = new Array(titik.length);
  const SEJAJAR = 4;
  let berikut = 0;
  async function pekerja() {
    while (berikut < titik.length) {
      const i = berikut++;
      const { lat, lng } = titik[i];
      const url = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat}&lon=${lng}`;
      let res = null;
      for (let coba = 0; coba < 3; coba++) {
        res = await ambil(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
        if (res.ok) break;
        await jeda(1000 * (coba + 1));
      }
      if (!res?.ok) throw new Error(`MET Norway menolak (${res?.status}) di ${lat},${lng}`);
      hasil[i] = uraiMetNorway(await res.json());
      if (jedaMs) await jeda(jedaMs);
    }
  }
  await Promise.all(Array.from({ length: SEJAJAR }, pekerja));
  return hasil;
}

/** Nilai di waktu t dari peta per jam; MET Norway berselang 6 jam di hari ketiga, jadi diambil jam terdekat sebelumnya */
export function nilaiPada(peta, t) {
  if (peta.has(t)) return peta.get(t);
  let terbaik = null;
  let tTerbaik = -Infinity;
  for (const [w, x] of peta) {
    if (w <= t && w > tTerbaik && t - w <= 6 * 3_600_000) {
      terbaik = x;
      tTerbaik = w;
    }
  }
  return terbaik;
}

/* ---------- Utama ---------- */

/**
 * Ambil semua wilayah. Wilayah yang gagal dari kedua sumber dilewati (berkas lamanya tetap dipakai oleh
 * langkah terbit di workflow), sehingga satu wilayah yang gagal tidak menghapus yang lain.
 */
export async function buatBerkas({
  ambil = fetch,
  sekarangMs = Date.now(),
  log = console.log,
  jedaMetMs,
  jedaAntarPermintaanMs = JEDA_ANTAR_PERMINTAAN_MS,
  wilayahDipakai = WILAYAH,
  /** id wilayah -> diambilPada berkas yang sudah terbit; wilayah yang masih segar dilewati */
  diambilSebelumnya = {}
} = {}) {
  const wilayah = [];
  const sumberPerWilayah = {};
  let pernahOpenMeteo = false;
  // Jeda sebelum tiap permintaan Open-Meteo kecuali yang pertama
  const sebelum = async (ms) => {
    if (pernahOpenMeteo && ms) await jeda(ms);
    pernahOpenMeteo = true;
  };
  let jatuhTempo = 0;
  for (const w of wilayahDipakai) {
    if (!perluDiambil(w, diambilSebelumnya[w.id], sekarangMs)) {
      log(`${w.id}: masih segar, dilewati`);
      continue;
    }
    jatuhTempo++;
    const { kolom, baris, titik } = titikWilayah(w);
    let data;
    let sumber = "Open-Meteo";
    try {
      data = await ambilOpenMeteo(titik, ambil, jedaAntarPermintaanMs, sebelum);
    } catch (e) {
      log(`${w.id}: ${e.message}; beralih ke MET Norway`);
      try {
        data = await ambilMetNorway(titik, ambil, jedaMetMs);
        sumber = "MET Norway";
      } catch (e2) {
        log(`${w.id}: dilewati, ${e2.message}`);
        continue;
      }
    }
    const waktu = jamKeluaran(sekarangMs);
    const kisi = susunKisi(w, kolom, baris, titik.length, waktu, (i, t) => nilaiPada(data[i], t), sekarangMs);
    kisi.sumber = sumber;
    kisi.langkah = w.langkah;
    wilayah.push(kisi);
    sumberPerWilayah[w.id] = sumber;
    log(`${w.id}: ${titik.length} titik dari ${sumber}`);
  }
  const sumber = Object.values(sumberPerWilayah)[0] ?? "Open-Meteo";
  return { skema: 1, sumber, dibuatPada: sekarangMs, wilayah, jatuhTempo };
}

/** Berkas yang ditulis: satu per wilayah, indeks kecil, dan wilayah.json lama (Kaltara) untuk aplikasi versi lama */
export function berkasKeluaran(hasil) {
  const keluar = {};
  for (const w of hasil.wilayah) {
    keluar[`wilayah-${w.id}.json`] = { skema: 1, sumber: w.sumber, dibuatPada: hasil.dibuatPada, wilayah: [w] };
  }
  const kaltara = hasil.wilayah.find((w) => w.id === "kaltara");
  if (kaltara) keluar["wilayah.json"] = { skema: 1, sumber: kaltara.sumber, dibuatPada: hasil.dibuatPada, wilayah: [kaltara] };
  return keluar;
}

/** Indeks semua wilayah yang berkasnya ada (yang baru dibuat dan yang tersisa dari jalan sebelumnya) */
export function buatIndeks(berkasAda) {
  const daftar = [];
  for (const w of WILAYAH) {
    const b = berkasAda[`wilayah-${w.id}.json`];
    const kisi = b?.wilayah?.[0];
    if (!kisi) continue;
    daftar.push({
      id: w.id,
      nama: w.nama,
      batas: { utara: w.utara, selatan: w.selatan, barat: w.barat, timur: w.timur },
      langkah: w.langkah,
      berkas: `wilayah-${w.id}.json`,
      ...(w.cadangan ? { cadangan: true } : {}),
      sumber: kisi.sumber ?? b.sumber,
      diambilPada: kisi.diambilPada
    });
  }
  return { skema: 1, wilayah: daftar };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Folder keluaran boleh berisi berkas dari jalan sebelumnya; yang gagal kali ini tetap dipakai
  const folder = process.argv[2] ?? "keluaran";
  await mkdir(folder, { recursive: true });
  const bacaAda = async () => {
    const ada = {};
    for (const nama of await readdir(folder)) {
      if (!/^wilayah-[a-z]+\.json$/.test(nama)) continue;
      try {
        ada[nama] = JSON.parse(await readFile(join(folder, nama), "utf8"));
      } catch {
        /* berkas rusak dilewati */
      }
    }
    return ada;
  };
  const diambilSebelumnya = {};
  for (const [nama, isi] of Object.entries(await bacaAda())) {
    const kisi = isi?.wilayah?.[0];
    if (kisi?.id && `wilayah-${kisi.id}.json` === nama) diambilSebelumnya[kisi.id] = kisi.diambilPada;
  }
  const hasil = await buatBerkas({ diambilSebelumnya });
  // Dibaca langkah terbit di workflow: tidak ada yang baru berarti tidak ada commit
  const tandai = async (berubah) => {
    if (process.env.GITHUB_OUTPUT) await writeFile(process.env.GITHUB_OUTPUT, `berubah=${berubah}\n`, { flag: "a" });
  };
  if (hasil.wilayah.length === 0) {
    await tandai(false);
    if (hasil.jatuhTempo > 0) {
      console.error("Semua wilayah yang perlu diperbarui gagal diambil; berkas lama tetap terbit");
      process.exit(1);
    }
    console.log("Semua wilayah masih segar; tidak ada yang diambil");
    process.exit(0);
  }
  for (const [nama, isi] of Object.entries(berkasKeluaran(hasil))) {
    await writeFile(join(folder, nama), JSON.stringify(isi));
  }
  const ada = await bacaAda();
  await writeFile(join(folder, "indeks.json"), JSON.stringify(buatIndeks(ada)));
  await tandai(true);
  console.log(`Ditulis ke ${folder}: ${Object.keys(ada).join(", ")}`);
}
