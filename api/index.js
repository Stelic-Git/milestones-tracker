// Vercel serverless function. vercel.json rewrites every /api/* request here; req.url keeps the original path.
import handler from '../server/app.js';
export const config = { maxDuration: 60 };
export default handler;
