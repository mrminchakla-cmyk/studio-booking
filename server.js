const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const TelegramBot = require('node-telegram-bot-api');
const multer = require('multer');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname)));

// Папка для чеков
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// Настройка загрузки файлов
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const uniqueName = Date.now() + '-' + Math.round(Math.random() * 1E9) + path.extname(file.originalname);
        cb(null, uniqueName);
    }
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

// --- БАЗА ДАННЫХ (SQLite) ---
const dbDir = path.join(__dirname, 'database');
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });
const db = new sqlite3.Database(path.join(dbDir, 'bookings.db'));

db.serialize(() => {
    db.run(`
        CREATE TABLE IF NOT EXISTS bookings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            booking_id INTEGER,
            date TEXT NOT NULL,
            time TEXT NOT NULL,
            start_date TEXT,
            end_date TEXT,
            start_time TEXT,
            end_time TEXT,
            client_name TEXT,
            client_phone TEXT,
            service TEXT,
            duration TEXT,
            price TEXT,
            status TEXT DEFAULT 'waiting',
            check_image TEXT,
            role TEXT DEFAULT 'client',
            booked_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);
});

// --- ТЕЛЕГРАМ БОТ ---
let bot = null;
if (process.env.BOT_TOKEN) {
    bot = new TelegramBot(process.env.BOT_TOKEN, { polling: false });
    console.log('🤖 Telegram бот инициализирован');
}

async function sendTelegramNotification(booking) {
    if (!bot || !process.env.ADMIN_CHAT_ID) return;
    
    const statusMap = {
        'waiting': '⏳ Ожидает подтверждения',
        'confirmed': '✅ Подтверждена',
        'active': '✅ Активна',
        'rejected': '❌ Отклонена',
        'cancelled': '❌ Отменена',
        'stolen': '🟥 УКРАДЕНА'
    };

    const message = `
🎧 **НОВАЯ БРОНЬ!**

📅 Дата: ${booking.date}
🕐 Время: ${booking.time}
👤 Клиент: ${booking.client_name || 'Не указан'}
📞 Телефон: ${booking.client_phone || 'Не указан'}
🎵 Услуга: ${booking.service || 'Не указана'}
💰 Сумма: ${booking.price || '0 ₽'}
📊 Статус: ${statusMap[booking.status] || booking.status}

🆔 ID: #${booking.booking_id || booking.id}
    `;

    try {
        await bot.sendMessage(process.env.ADMIN_CHAT_ID, message, { parse_mode: 'Markdown' });
        console.log('✅ Уведомление отправлено админу');
    } catch (error) {
        console.error('❌ Ошибка отправки уведомления:', error);
    }
}

// --- API ЭНДПОИНТЫ ---

// Получить все брони
app.get('/api/bookings', (req, res) => {
    const { date, status } = req.query;
    let query = "SELECT * FROM bookings";
    const params = [];
    const conditions = [];

    if (date) { conditions.push("date LIKE ?"); params.push(`%${date}%`); }
    if (status) { conditions.push("status = ?"); params.push(status); }

    if (conditions.length > 0) query += " WHERE " + conditions.join(" AND ");
    query += " ORDER BY id DESC";

    db.all(query, params, (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
});

// Получить брони на дату
app.get('/api/bookings/date/:date', (req, res) => {
    const { date } = req.params;
    db.all(
        "SELECT * FROM bookings WHERE date LIKE ? AND status NOT IN ('cancelled', 'rejected') ORDER BY time",
        [`%${date}%`],
        (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const booked = {};
            rows.forEach(row => { booked[row.time] = 'booked'; });
            res.json(booked);
        }
    );
});

// Создать бронь
app.post('/api/bookings', upload.single('check'), async (req, res) => {
    try {
        const { date, time, start_date, end_date, start_time, end_time, client_name, client_phone, service, duration, price, status, role, booking_id } = req.body;
        const checkImage = req.file ? req.file.filename : null;

        db.run(
            `INSERT INTO bookings (booking_id, date, time, start_date, end_date, start_time, end_time, client_name, client_phone, service, duration, price, status, role, check_image)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [booking_id || null, date, time, start_date || null, end_date || null, start_time || null, end_time || null,
             client_name || null, client_phone || null, service || null, duration || null, price || null, status || 'waiting', role || 'client', checkImage],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                const newBooking = { id: this.lastID, booking_id: booking_id || this.lastID, date, time, start_date, end_date, start_time, end_time, client_name, client_phone, service, duration, price, status: status || 'waiting', role: role || 'client', check_image: checkImage };
                sendTelegramNotification(newBooking);
                res.status(201).json({ success: true, booking: newBooking });
            }
        );
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Обновить статус
app.put('/api/bookings/:id/status', async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    db.get("SELECT * FROM bookings WHERE id = ?", [id], async (err, booking) => {
        if (err || !booking) return res.status(404).json({ error: 'Бронь не найдена' });

        db.run("UPDATE bookings SET status = ? WHERE id = ?", [status, id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            const updatedBooking = { ...booking, status };
            sendTelegramNotification(updatedBooking);
            res.json({ success: true, booking: updatedBooking });
        });
    });
});

// Получить чек
app.get('/api/check/:filename', (req, res) => {
    const filePath = path.join(uploadDir, req.params.filename);
    if (fs.existsSync(filePath)) res.sendFile(filePath);
    else res.status(404).json({ error: 'Файл не найден' });
});

// Удалить бронь
app.delete('/api/bookings/:id', (req, res) => {
    const { id } = req.params;
    db.get("SELECT * FROM bookings WHERE id = ?", [id], (err, booking) => {
        if (err || !booking) return res.status(404).json({ error: 'Бронь не найдена' });
        if (booking.check_image) {
            const filePath = path.join(uploadDir, booking.check_image);
            if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        }
        db.run("DELETE FROM bookings WHERE id = ?", [id], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
    });
});

// Статистика
app.get('/api/admin/stats', (req, res) => {
    db.get(
        `SELECT COUNT(*) as total,
                SUM(CASE WHEN status = 'active' OR status = 'confirmed' THEN 1 ELSE 0 END) as active,
                SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) as waiting,
                SUM(CASE WHEN status = 'cancelled' OR status = 'rejected' THEN 1 ELSE 0 END) as cancelled,
                SUM(CASE WHEN status = 'stolen' THEN 1 ELSE 0 END) as stolen
         FROM bookings`,
        (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(row || { total: 0, active: 0, waiting: 0, cancelled: 0, stolen: 0 });
        }
    );
});

app.listen(PORT, () => {
    console.log(`🚀 Сервер запущен на порту ${PORT}`);
    console.log(`📱 Мини-апп: http://localhost:${PORT}`);
});