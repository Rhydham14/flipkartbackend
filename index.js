require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use('/api/actions', require('./routes/actions'));
app.use('/api/traffic', require('./routes/traffic'));
app.use('/api/advice', require('./routes/advice'));
app.use('/api/gemini', require('./routes/gemini'));
app.use('/api/mapping', require('./routes/mapping'));
app.use('/api/fulfilment', require('./routes/fulfilment'));
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api', require('./routes/api'));

const dist = path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

const port = process.env.PORT || 5000;
mongoose
  .connect(process.env.MONGODB_URI)
  .then(() => {
    console.log('MongoDB connected');
    // Bind to localhost only: the app has no login, so it must not be exposed on the network.
    app.listen(port, '127.0.0.1', () => console.log(`API on http://localhost:${port}`));
    require('./lib/scheduler').start();
  })
  .catch((e) => {
    console.error('MongoDB connection failed:', e.message);
    process.exit(1);
  });
