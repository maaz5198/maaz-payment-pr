import 'dotenv/config';
import mongoose from 'mongoose';
import app from './app.js';

const port = Number(process.env.PORT) || 4000;
const mongoUri = process.env.MONGODB_URI;

if (!mongoUri) {
  throw new Error('MONGODB_URI must be configured.');
}

await mongoose.connect(mongoUri);
app.listen(port, () => {
  console.log(`Payment store API listening on http://localhost:${port}`);
});
