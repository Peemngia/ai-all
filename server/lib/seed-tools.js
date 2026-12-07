// Seed catalogue: only tools that offer a genuine free tier or are free/open-source to self-host.
// Limits are intentionally described qualitatively; providers change quotas, so admins should verify.
const T = [
  ['Ollama', 'Run open-weight LLMs locally. Fully free and open source.', 'รันโมเดลภาษาโอเพนซอร์สในเครื่อง ฟรีและโอเพนซอร์สเต็มรูปแบบ', 'LLM (local)', 'Free; limited only by your hardware', 'https://ollama.com'],
  ['Hugging Face', 'Model hub with free Inference API and free Spaces hosting.', 'ศูนย์รวมโมเดล มี Inference API และ Spaces ระดับฟรี', 'Hub', 'Free tier with rate limits', 'https://huggingface.co'],
  ['Google AI Studio', 'Gemini models with a free tier for prototyping.', 'โมเดล Gemini พร้อมระดับฟรีสำหรับทดลอง', 'LLM (cloud)', 'Free tier with rate limits', 'https://aistudio.google.com'],
  ['Groq', 'Fast hosted open models with a free developer tier.', 'โมเดลเปิดบนคลาวด์ ความเร็วสูง มีระดับฟรีสำหรับนักพัฒนา', 'LLM (cloud)', 'Free tier with rate limits', 'https://groq.com'],
  ['OpenRouter', 'Unified API; includes models marked free.', 'API เดียวเข้าถึงหลายโมเดล มีโมเดลที่ติดป้ายฟรี', 'Gateway', 'Free models with rate limits', 'https://openrouter.ai'],
  ['Cloudflare Workers AI', 'Serverless inference with a free daily allowance.', 'บริการอนุมานแบบ serverless มีโควตารายวันฟรี', 'LLM (cloud)', 'Free daily allowance', 'https://developers.cloudflare.com/workers-ai/'],
  ['GitHub Models', 'Try hosted models from GitHub with a free tier.', 'ทดลองใช้โมเดลบน GitHub ผ่านระดับฟรี', 'LLM (cloud)', 'Free tier with rate limits', 'https://github.com/marketplace/models'],
  ['whisper.cpp', 'Local speech-to-text, MIT licensed.', 'แปลงเสียงเป็นข้อความในเครื่อง สัญญาอนุญาต MIT', 'Speech', 'Free; local', 'https://github.com/ggml-org/whisper.cpp'],
  ['Tesseract OCR', 'Local OCR engine, Apache-2.0.', 'โปรแกรม OCR ในเครื่อง สัญญาอนุญาต Apache-2.0', 'Vision', 'Free; local', 'https://github.com/tesseract-ocr/tesseract'],
  ['FFmpeg', 'Local audio/video processing toolkit.', 'ชุดเครื่องมือจัดการวิดีโอและเสียงในเครื่อง', 'Video', 'Free; local', 'https://ffmpeg.org'],
];
module.exports = db => { const i = db.prepare('INSERT OR IGNORE INTO tools(name,desc_en,desc_th,category,free_limits,url) VALUES(?,?,?,?,?,?)'); for (const t of T) i.run(...t);
  // AI rows that are also chat providers take their live status from the provider (one health system).
  const l = db.prepare('UPDATE tools SET provider_id=? WHERE name=? AND provider_id IS NULL'); for (const [n, id] of [['Ollama', 'ollama'], ['Google AI Studio', 'gemini'], ['Groq', 'groq'], ['OpenRouter', 'openrouter']]) l.run(id, n); };
