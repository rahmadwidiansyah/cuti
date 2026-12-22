<script setup>
import { X, UsersRound } from 'lucide-vue-next'

defineProps({
  form: { type: Object, required: true },
  error: { type: String, default: '' },
  loading: { type: Boolean, default: false },
  showDemo: { type: Boolean, default: false },
  bubbleOpen: { type: Boolean, default: false },
  accounts: { type: Array, default: () => [] },
  demoPassword: { type: String, default: '' },
})
defineEmits(['submit', 'fill', 'update:bubbleOpen'])
</script>

<template>
<main class="login-page">
  <section class="login-brand">
    <div class="brand-lockup">
      <span class="brand-mark">TU</span>
      <span><strong>TU DIGITAL</strong><small>Modul pengelolaan cuti</small></span>
    </div>
    <div class="login-message">
      <h1>Pengajuan cuti dalam satu alur yang jelas.</h1>
      <p>Ajukan cuti, pantau saldo, dan lihat posisi pengajuan tanpa berpindah proses.</p>
    </div>
    <p class="login-footer">Aplikasi internal · TU Digital</p>
  </section>
  <section class="login-panel">
    <form class="login-card" @submit.prevent="$emit('submit')">
      <p class="eyebrow">AKSES PEGAWAI DAN PETUGAS</p>
      <h2>Masuk ke akun</h2>
      <p class="muted">Gunakan akun TU Digital yang diberikan administrator.</p>
      <p v-if="error" class="alert alert-danger" role="alert">{{ error }}</p>
      <label for="username">Nama pengguna</label>
      <input id="username" v-model.trim="form.username" autocomplete="username" required />
      <label for="password">Kata sandi</label>
      <input id="password" v-model="form.password" type="password" autocomplete="current-password" required />
      <button class="button button-primary button-wide" type="submit" :disabled="loading">
        {{ loading ? 'Memeriksa akun…' : 'Masuk' }}
      </button>
      <p v-if="showDemo" class="demo-hint">
        Untuk seed lokal: akun demo memakai kata sandi <strong>Cuti123!</strong>. Jangan gunakan akun seed di luar lingkungan demo.
      </p>
    </form>

    <!-- Bubble login cepat (hanya di development) -->
    <div v-if="showDemo" class="demo-login-bubble">
      <div v-if="bubbleOpen" class="demo-bubble-menu" role="menu" aria-label="Pilih akun demo">
        <div class="demo-bubble-head">
          <div>
            <strong>Masuk sebagai</strong>
            <small>Pilih peran untuk mengisi kredensial otomatis</small>
          </div>
          <button class="demo-bubble-close" type="button" @click="$emit('update:bubbleOpen', false)" aria-label="Tutup">
            <X :size="16" aria-hidden="true" />
          </button>
        </div>
        <ul class="demo-bubble-list">
          <li v-for="account in accounts" :key="account.username">
            <button type="button" role="menuitem" @click="$emit('fill', account)">
              <span class="demo-account-mark" aria-hidden="true">{{ account.label.slice(0, 1) }}</span>
              <span class="demo-account-text">
                <strong>{{ account.label }}</strong>
                <small>{{ account.username }} · {{ account.role }}</small>
              </span>
            </button>
          </li>
        </ul>
        <p class="demo-bubble-foot">Kata sandi diisi otomatis: <strong>{{ demoPassword }}</strong></p>
      </div>
      <button
        class="demo-bubble-toggle"
        :class="{ open: bubbleOpen }"
        type="button"
        :aria-expanded="bubbleOpen"
        aria-label="Pilih akun demo"
        @click="$emit('update:bubbleOpen', !bubbleOpen)"
      >
        <UsersRound :size="20" aria-hidden="true" />
      </button>
    </div>
  </section>
</main>
</template>
