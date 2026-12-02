# Akuarium Pintar ESP32

Simulasi penggantian air dan pengendalian suhu akuarium berbasis ESP32. Dashboard menampilkan pH, kekeruhan, suhu, level, status aktuator, grafik, dan log pergantian air.

## Jalankan demo

Buka [dashboard](https://akuarium-pintar-4f.focuspleaseleo.chatgpt.site) dan pilih **Simulasi**. Tujuh skenario S1–S7 dapat dicoba tanpa menjalankan firmware atau broker. Slider dapat mengubah nilai individual. Menggeser slider level menghentikan perubahan level otomatis agar batas pengaman mudah diuji. Mode manual dalam simulasi tetap memakai interlock.

## Jalankan rangkaian Wokwi

Buka [rangkaian Akuarium Pintar di Wokwi](https://wokwi.com/projects/482311295872676865), tekan **Start the simulation**, lalu sambungkan tab **Perangkat** di dashboard. Untuk membuat salinan dari sumber, buka [proyek ESP32 baru](https://wokwi.com/projects/new/esp32). File rangkaian tersedia di [simulator/smart_aquarium](simulator/smart_aquarium).

1. Tempel isi `smart_aquarium.ino` ke tab `sketch.ino`. Ganti `diagram.json` dengan file repo.
2. Dari menu tab, pilih **Upload file(s)...** dan tambahkan `controller.h` serta `libraries.txt`.
3. Tekan **Start the simulation**. Serial Monitor menunjukkan keputusan edge dan pesan `MQTT READY` saat broker terhubung.
4. Buka tab **Perangkat** pada dashboard. Gunakan topik `akuarium/kelompok4f/panel` dan tekan **Sambungkan**.

Potensiometer di kiri atas mengatur pH, dan potensiometer di bawahnya mengatur kekeruhan. Sensor ultrasonik mewakili perubahan level secara manual dalam Wokwi. Simulasi browser memiliki model sederhana yang akan mengubah level dan kualitas air saat aktuator bekerja.

| Pembacaan | Cara mengatur di Wokwi |
| --- | --- |
| pH 7,2 / 5,8 / 8,8 | Sekitar 51% / 41% / 63% pada potensiometer pH |
| Kekeruhan 7 / 30 / 80 NTU | Sekitar 7% / 30% / 80% pada potensiometer kekeruhan |
| Level 87,5% / 40% / 90% / 95% | Atur jarak HC-SR04 ke 5 / 24 / 4 / 2 cm |
| Suhu 27–28 °C / 20 °C / 34 °C | Atur kontrol suhu DS18B20 |

Empat LED menandai pompa isi (hijau), pompa kuras (oranye), pemanas (kuning), dan kipas (biru). LED merah dan buzzer menunjukkan alarm. Pemanas memakai jendela 10 detik; isi dan kipas memakai PWM.

## Jalankan dashboard dan riwayat di komputer

Syaratnya Node.js 22.12 atau yang lebih baru.

```powershell
npm ci
Copy-Item .env.example .env
npm start
```

Buka [http://127.0.0.1:4173](http://127.0.0.1:4173). Backend memakai SQLite jika `MYSQL_URL` kosong. Untuk MySQL, buat basis data kosong `aquarium`, beri akses pada akun aplikasi, dan isi `MYSQL_URL` dalam `.env`. Backend membuat tabel `readings` dan `cycles` saat pertama dijalankan.

Untuk kontrol manual perangkat, buat nilai acak di `DEVICE_CONTROL_KEY` minimal 24 karakter, lalu gunakan kunci yang sama di `.env` dan `device.local.h` pada firmware. Gunakan proyek Wokwi pribadi untuk konfigurasi berkunci. Kunci kosong menjaga firmware pada pemantauan saja. Versi situs menggunakan kontrol manual pada mode simulasi browser.

## Alur dan pengaman

- ESP32 membaca sensor setiap detik. Median tiga pembacaan menyaring level, dan rata-rata lima pembacaan menyaring pH, kekeruhan, dan suhu.
- FIS Mamdani mengolah pH dan kekeruhan menjadi skor ganti air (KGA), level dan perubahan level menjadi PWM pengisian, serta suhu menjadi target pemanas dan kipas.
- FSM menangani IDLE, DRAIN, REFILL, dan ALARM. Dua sampel dengan KGA ≥ 60 memulai pengurasan, pengurasan berhenti pada 40%, dan pengisian otomatis berhenti pada 90%. Pada 95% kedua pompa berhenti. Level < 50% mematikan pemanas. Sensor invalid dan waktu pompa lebih dari 180 detik memicu alarm.
- Telemetri diterbitkan setiap 5 detik pada `/telemetri` (QoS 0). Perubahan keadaan dikirim ke `/status` (QoS 1, retained). Perintah opsional memakai `/perintah` (QoS 1); tanda tangan HMAC dan penanda boot menolak pesan yang diubah atau diputar ulang.
- Inferensi, interlock, dan keluaran aktuator berjalan di ESP32. Backend mencatat dan mengirim data melalui REST dan WebSocket. Mode manual firmware berakhir setelah 30 detik tanpa perintah. Broker publik dipakai untuk simulasi data, dan implementasi ini ditujukan untuk praktikum.

## Verifikasi

```powershell
npm run check
```

Otomasi menguji S1–S7, sensor invalid, batas waktu pompa, dan alur MQTT → basis data → WebSocket/REST → MQTT menggunakan broker uji lokal. Implementasi MySQL diuji dengan menulis tiga status dan membaca hasil satu siklus. Rincian skenario di dokumen proyek melaporkan batas pengujian terpisah untuk setiap lingkungan.
