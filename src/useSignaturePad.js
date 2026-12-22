// Mekanik menggambar tanda tangan di canvas. Logika bisnis (simpan/unggah)
// tetap di App.vue. Dipindah verbatim dari App.vue.
export function createSignaturePad(canvasRef, hasDrawnRef) {
  let drawing = false

  function signaturePoint(event, canvas) {
    const rect = canvas.getBoundingClientRect()
    return {
      x: (event.clientX - rect.left) * (canvas.width / rect.width),
      y: (event.clientY - rect.top) * (canvas.height / rect.height),
    }
  }

  function startSignatureDraw(event) {
    drawing = true
    const canvas = event.currentTarget
    const point = signaturePoint(event, canvas)
    const ctx = canvas.getContext('2d')
    ctx.strokeStyle = '#142f3a'
    ctx.lineWidth = 2
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(point.x, point.y)
    hasDrawnRef.value = true
  }

  function drawSignature(event) {
    if (!drawing) return
    const canvas = event.currentTarget
    const point = signaturePoint(event, canvas)
    const ctx = canvas.getContext('2d')
    ctx.lineTo(point.x, point.y)
    ctx.stroke()
  }

  function endSignatureDraw() {
    drawing = false
  }

  function clearSignatureCanvas() {
    const canvas = canvasRef.value
    if (!canvas) return
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
    hasDrawnRef.value = false
  }

  return { startSignatureDraw, drawSignature, endSignatureDraw, clearSignatureCanvas }
}
