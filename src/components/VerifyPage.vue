<script setup>
import { statusLabel } from '../status.js'

const token = defineModel('token', { type: String, default: '' })
defineProps({
  error: { type: String, default: '' },
  result: { type: Object, default: null },
})
defineEmits(['submit'])
</script>

<template>
<section class="content-stack">
  <section class="panel">
    <header class="panel-heading">
      <h2>Verifikasi dokumen</h2>
    </header>
    <form class="admin-filter-row" @submit.prevent="$emit('submit')">
      <div class="field">
        <label for="verify-token">Token verifikasi</label>
        <input id="verify-token" v-model="token" type="text" placeholder="Token dari QR code" />
      </div>
      <button class="button button-primary" type="submit">Periksa</button>
    </form>
    <p v-if="error" class="alert alert-danger">{{ error }}</p>
    <div v-if="result" class="verify-result">
      <p><strong>{{ result.document.requestNumber }}</strong> · {{ statusLabel(result.document.requestStatus) }}</p>
      <p class="muted">{{ result.document.employeeName }} · {{ result.document.employeeCategory }}</p>
      <p class="muted">Nomor surat: {{ result.document.letterNumber || '—' }}</p>
      <p class="muted">Hash dokumen: <code>{{ result.document.sha256 }}</code></p>
      <h3>Penandatangan ({{ result.signatures.length }})</h3>
      <ul>
        <li v-for="(sig, index) in result.signatures" :key="index">
          {{ sig.signer_role_code }} — {{ sig.signer_name }}<span v-if="sig.decision"> ({{ sig.decision }})</span>
        </li>
      </ul>
    </div>
  </section>
</section>
</template>
