// Prakiraan cuaca per wilayah untuk aplikasi Titik Tapak.
//
// Dijalankan tiap jam oleh .github/workflows/cuaca-wilayah.yml (repo publik: menit Actions gratis).
// Mengambil prakiraan per jam untuk kisi tetap tiap wilayah sekali saja, lalu menulis satu berkas JSON yang dibaca
// semua HP. Dengan begitu jumlah akun tidak menambah permintaan ke layanan cuaca, dan batas harian per IP di
// jaringan pengguna (Open-Meteo gratis: 10.000 panggilan per hari per IP) tidak lagi menghentikan cuaca.
//
// Sumber utama Open-Meteo; bila menolak (mis. kode 429) dipakai MET Norway (Locationforecast 2.0, CC BY 4.0),
// yang meminta User-Agent berisi nama aplikasi dan alamat kontak (di sini alamat repo ini).
//
// Format keluaran sama dengan kisi yang disimpan aplikasi (src/lib/kuotaCuaca.ts: kemasGrid/bukaGrid).

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Tiap wilayah paling banyak 575 titik, di bawah batas Open-Meteo 600 panggilan per menit; antar-wilayah diberi jeda.
export const WILAYAH = [
  // Kalimantan Utara: Krayan, Malinau, Bulungan, Tarakan, Nunukan dan sekitarnya (rapat)
  { id: "kaltara", nama: "Kalimantan Utara", utara: 4.75, selatan: 1.0, barat: 114.5, timur: 118.25, langkah: 0.25 },
  // Seluruh Kalimantan (lebih renggang), untuk peta yang diperkecil atau lokasi di luar Kaltara
  { id: "kalimantan", nama: "Kalimantan", utara: 7.5, selatan: -4.5, barat: 108.5, timur: 119.5, langkah: 0.5 },
  // Sumatera (lebih renggang)
  { id: "sumatera", nama: "Sumatera", utara: 6.0, selatan: -6.0, barat: 95.0, timur: 106.0, langkah: 0.5 }
];

/** Jeda antar-permintaan Open-Meteo agar jumlah titik per menit tetap di bawah 600 */
const JEDA_ANTAR_WILAYAH_MS = 61_000;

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

async function ambilOpenMeteo(titik, ambil) {
  const res = await ambil(urlOpenMeteo(titik), { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`Open-Meteo menolak (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return uraiOpenMeteo(await res.json(), titik.length);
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
  jedaAntarWilayahMs = JEDA_ANTAR_WILAYAH_MS,
  wilayahDipakai = WILAYAH
} = {}) {
  const wilayah = [];
  const sumberPerWilayah = {};
  let pernahOpenMeteo = false;
  for (const w of wilayahDipakai) {
    const { kolom, baris, titik } = titikWilayah(w);
    let data;
    let sumber = "Open-Meteo";
    try {
      if (pernahOpenMeteo && jedaAntarWilayahMs) await jeda(jedaAntarWilayahMs);
      pernahOpenMeteo = true;
      data = await ambilOpenMeteo(titik, ambil);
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
  return { skema: 1, sumber, dibuatPada: sekarangMs, wilayah };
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
  const hasil = await buatBerkas();
  if (hasil.wilayah.length === 0) {
    console.error("Semua wilayah gagal diambil");
    process.exit(1);
  }
  for (const [nama, isi] of Object.entries(berkasKeluaran(hasil))) {
    await writeFile(join(folder, nama), JSON.stringify(isi));
  }
  const ada = {};
  for (const nama of await readdir(folder)) {
    if (!/^wilayah-[a-z]+\.json$/.test(nama)) continue;
    try {
      ada[nama] = JSON.parse(await readFile(join(folder, nama), "utf8"));
    } catch {
      /* berkas rusak dilewati */
    }
  }
  await writeFile(join(folder, "indeks.json"), JSON.stringify(buatIndeks(ada)));
  console.log(`Ditulis ke ${folder}: ${Object.keys(ada).join(", ")}`);
}
