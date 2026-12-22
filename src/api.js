// Helper fetch bersama. Dipindah verbatim dari App.vue.
export function errorText(error) {
  return error instanceof Error ? error.message : 'Permintaan gagal. Coba lagi.'
}

export async function api(path, options = {}) {
  const headers = new Headers(options.headers || {})
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const response = await fetch(`/api${path}`, {
    credentials: 'same-origin',
    ...options,
    headers,
  })
  const contentType = response.headers.get('content-type') || ''
  const data = contentType.includes('application/json') ? await response.json() : null
  if (!response.ok) {
    const error = new Error(data?.error || `Permintaan gagal (${response.status}).`)
    error.status = response.status
    error.details = data?.details || null
    throw error
  }
  return data
}
