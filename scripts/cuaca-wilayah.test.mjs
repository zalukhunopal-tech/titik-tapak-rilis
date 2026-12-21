import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TITIK_PER_PERMINTAAN,
  WILAYAH,
  berkasKeluaran,
  buatBerkas,
  buatIndeks,
  nilaiPada,
  panggilanPerHari,
  perluDiambil,
  titikWilayah,
  uraiMetNorway
} from "./cuaca-wilayah.mjs";

const KALTARA = [WILAYAH[0]];

const SEKARANG = Date.UTC(2026, 11, 20, 15, 20);

function jawabanOpenMeteo(url) {
  const p = new URL(url).searchParams;
  const n = p.get("latitude").split(",").length;
  const awal = Date.UTC(2026, 11, 20);
  const time = Array.from({ length: 96 }, (_, i) => new Date(awal + i * 3_600_000).toISOString().slice(0, 16));
  return Array.from({ length: n }, () => ({
    hourly: {
      time,
      temperature_2m: time.map(() => 27.34),
      precipitation: time.map((_, j) => (j % 5 === 0 ? 1.2 : 0)),
      cloud_cover: time.map(() => 60),
      wind_speed_10m: time.map(() => 3),
      wind_direction_10m: time.map(() => 270)
    }
  }));
}

function jawabanMet() {
  const ts = [];
  for (let i = 0; i < 60; i++) {
    ts.push({
      time: new Date(Date.UTC(2026, 11, 20, 15) + i * 3_600_000).toISOString().replace(".000", ""),
      data: {
        instant: { details: { air_temperature: 25, cloud_area_fraction: 80, wind_speed: 2, wind_from_direction: 0 } },
        next_1_hours: { details: { precipitation_amount: 0.4 } }
      }
    });
  }
  for (let i = 60; i < 84; i += 6) {
    ts.push({
      time: new Date(Date.UTC(2026, 11, 20, 15) + i * 3_600_000).toISOString().replace(".000", ""),
      data: { instant: { details: { air_temperature: 24 } }, next_6_hours: { details: { precipitation_amount: 6 } } }
    });
  }
  return { properties: { timeseries: ts } };
}

const respon = (status, body) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) });

test("kisi Kaltara 0,25 derajat = 16 x 16 titik, di bawah batas 600 panggilan per menit", () => {
  const { kolom, baris, titik } = titikWilayah(WILAYAH[0]);
  assert.equal(kolom, 16);
  assert.equal(baris, 16);
  assert.equal(titik.length, 256);
  assert.deepEqual(titik[0], { lat: 4.75, lng: 114.5 });
  assert.deepEqual(titik.at(-1), { lat: 1, lng: 118.25 });
});

test("berkas dari Open-Meteo: 72 jam mulai jam sekarang, angka dibulatkan", async () => {
  const b = await buatBerkas({ ambil: async (url) => respon(200, jawabanOpenMeteo(url)), sekarangMs: SEKARANG, log: () => {}, wilayahDipakai: KALTARA });
  assert.equal(b.sumber, "Open-Meteo");
  const w = b.wilayah[0];
  assert.equal(w.waktu.length, 72);
  assert.equal(w.waktu[0], Date.UTC(2026, 11, 20, 15));
  assert.equal(w.suhu[0].length, 256);
  assert.equal(w.suhu[0][0], 27.3);
  assert.equal(w.anginU[0][0], 3);
  assert.equal(w.diambilPada, SEKARANG);
});

test("Open-Meteo menolak 429: beralih ke MET Norway dengan User-Agent aplikasi", async () => {
  const agen = new Set();
  const b = await buatBerkas({
    ambil: async (url, opsi) => {
      if (url.includes("open-meteo")) return respon(429, { error: true, reason: "Daily API request limit exceeded." });
      agen.add(opsi.headers["User-Agent"]);
      return respon(200, jawabanMet());
    },
    sekarangMs: SEKARANG,
    log: () => {},
    jedaMetMs: 0,
    wilayahDipakai: KALTARA
  });
  assert.equal(b.sumber, "MET Norway");
  assert.ok([...agen][0].startsWith("TitikTapak/1.0"));
  const w = b.wilayah[0];
  assert.equal(w.suhu[0][0], 25);
  assert.equal(w.hujan[0][0], 0.4);
  // Jam ke-62 memakai data 6 jam (6 mm / 6 jam)
  assert.equal(w.hujan[62][0], 1);
  assert.equal(w.suhu[71][0], 24);
});

test("nilai di antara selang 6 jam memakai jam terdekat sebelumnya", () => {
  const p = uraiMetNorway(jawabanMet());
  const t = Date.UTC(2026, 11, 20, 15) + 63 * 3_600_000;
  assert.equal(nilaiPada(p, t).suhu, 24);
});

test("jatah Open-Meteo: di bawah 9.000 panggilan per hari dan 5.000 per jam", () => {
  assert.deepEqual(WILAYAH.map((w) => w.id), ["kaltara", "kalimantan", "sumatera", "indonesia"]);
  assert.ok(panggilanPerHari() < 9000, String(panggilanPerHari()));
  const semua = WILAYAH.reduce((n, w) => n + titikWilayah(w).titik.length, 0);
  assert.ok(semua < 5000, String(semua));
  assert.ok(TITIK_PER_PERMINTAAN * 2 < 600);
  assert.equal(titikWilayah(WILAYAH[3]).titik.length, 912);
});

test("permintaan Open-Meteo dipecah paling banyak 240 titik, hasil tetap urut", async () => {
  const ukuran = [];
  const b = await buatBerkas({
    ambil: async (url) => {
      ukuran.push(new URL(url).searchParams.get("latitude").split(",").length);
      return respon(200, jawabanOpenMeteo(url));
    },
    sekarangMs: SEKARANG,
    log: () => {},
    jedaAntarPermintaanMs: 0,
    wilayahDipakai: [WILAYAH[1]]
  });
  assert.deepEqual(ukuran, [240, 240, 95]);
  assert.equal(b.wilayah[0].suhu[0].length, 575);
});

test("wilayah yang berkasnya masih segar tidak diambil lagi", async () => {
  const diminta = [];
  const b = await buatBerkas({
    ambil: async (url) => {
      diminta.push(url);
      return respon(200, jawabanOpenMeteo(url));
    },
    sekarangMs: SEKARANG,
    log: () => {},
    jedaAntarPermintaanMs: 0,
    wilayahDipakai: [WILAYAH[0], WILAYAH[3]],
    // Kaltara (tiap 3 jam) diambil 2 jam 50 menit lalu: perlu; Indonesia (tiap 12 jam) 5 jam lalu: masih segar
    diambilSebelumnya: { kaltara: SEKARANG - 170 * 60_000, indonesia: SEKARANG - 5 * 3_600_000 }
  });
  assert.deepEqual(b.wilayah.map((w) => w.id), ["kaltara"]);
  assert.equal(b.jatuhTempo, 1);
  assert.equal(diminta.length, 2);
  assert.equal(perluDiambil(WILAYAH[0], SEKARANG - 60 * 60_000, SEKARANG), false);
  assert.equal(perluDiambil(WILAYAH[0], undefined, SEKARANG), true);
});

test("wilayah yang gagal dari kedua sumber dilewati, yang lain tetap terbit; berkas per wilayah dan indeks", async () => {
  const b = await buatBerkas({
    ambil: async (url) => {
      // Sumatera (bujur 95..106) gagal di kedua sumber
      if (url.includes("open-meteo")) {
        const lng = new URL(url).searchParams.get("longitude").split(",").map(Number);
        if (lng[0] < 107) return respon(503, {});
        return respon(200, jawabanOpenMeteo(url));
      }
      return respon(503, {});
    },
    sekarangMs: SEKARANG,
    log: () => {},
    jedaMetMs: 0,
    jedaAntarPermintaanMs: 0
  });
  assert.deepEqual(b.wilayah.map((w) => w.id), ["kaltara", "kalimantan"]);
  const keluar = berkasKeluaran(b);
  assert.deepEqual(Object.keys(keluar).sort(), ["wilayah-kalimantan.json", "wilayah-kaltara.json", "wilayah.json"]);
  assert.equal(keluar["wilayah.json"].wilayah[0].id, "kaltara");
  // Berkas Sumatera dari jalan sebelumnya tetap masuk indeks
  const lama = { skema: 1, wilayah: [{ id: "sumatera", sumber: "MET Norway", diambilPada: SEKARANG - 3_600_000 }] };
  const indeks = buatIndeks({ ...keluar, "wilayah-sumatera.json": lama });
  assert.deepEqual(indeks.wilayah.map((w) => w.id), ["kaltara", "kalimantan", "sumatera"]);
  assert.equal(indeks.wilayah[0].langkah, 0.25);
  assert.equal(indeks.wilayah[2].diambilPada, SEKARANG - 3_600_000);
  assert.equal(indeks.wilayah[0].cadangan, undefined);
  // Wilayah cadangan ditandai di indeks
  const indo = { skema: 1, wilayah: [{ id: "indonesia", sumber: "Open-Meteo", diambilPada: SEKARANG }] };
  const indeks2 = buatIndeks({ "wilayah-indonesia.json": indo });
  assert.equal(indeks2.wilayah[0].cadangan, true);
  assert.equal(indeks2.wilayah[0].langkah, 1);
});
