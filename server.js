const APP_NAME = "PingPong";

const express = require("express");
const app = express();
const http = require("http").createServer(app);
const io = require("socket.io")(http);
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const crypto = require("crypto");

// ---------- Admin Config ----------
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";
let adminSessions = new Set();
let socketsByUserId = {}; // userId -> socket.id
let pendingDisconnects = {}; // userId -> { timer, roomId }  (reconnect grace period)

app.use(cors());
app.use(express.json());
app.use(express.static("public"));
app.use("/admin", express.static("admin"));

// ---------- Folders ----------
const DATA_FOLDER = path.join(__dirname, "data");
const MUSIC_FOLDER = path.join(__dirname, "uploads/music");
const PHOTO_FOLDER = path.join(__dirname, "uploads/photos");
const BG_FOLDER = path.join(__dirname, "uploads/backgrounds");
const FRAME_FOLDER = path.join(__dirname, "uploads/frames");

[DATA_FOLDER, MUSIC_FOLDER, PHOTO_FOLDER, BG_FOLDER, FRAME_FOLDER].forEach((dir) => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

app.use("/music", express.static(MUSIC_FOLDER));
app.use("/photos", express.static(PHOTO_FOLDER));
app.use("/backgrounds", express.static(BG_FOLDER));
app.use("/frames", express.static(FRAME_FOLDER));

// ---------- File Upload Config ----------
const musicStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, MUSIC_FOLDER),
    filename: (req, file, cb) => cb(null, Date.now() + "-" + file.originalname)
});
const upload = multer({ storage: musicStorage });

const photoStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, PHOTO_FOLDER),
    filename: (req, file, cb) => cb(null, Date.now() + "-" + file.originalname)
});
const uploadPhoto = multer({ storage: photoStorage });

const bgStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, BG_FOLDER),
    filename: (req, file, cb) => cb(null, Date.now() + "-" + file.originalname)
});
const uploadBg = multer({ storage: bgStorage });

const frameStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, FRAME_FOLDER),
    filename: (req, file, cb) => cb(null, Date.now() + "-" + file.originalname)
});
const uploadFrame = multer({ storage: frameStorage });

// ---------- Data Files ----------
const USERS_FILE = path.join(DATA_FOLDER, "users.json");
const ROOMS_FILE = path.join(DATA_FOLDER, "rooms.json");
const MESSAGES_FILE = path.join(DATA_FOLDER, "messages.json");
const TRANSACTIONS_FILE = path.join(DATA_FOLDER, "transactions.json");
const EXCHANGES_FILE = path.join(DATA_FOLDER, "exchanges.json");
const GIFTLOG_FILE = path.join(DATA_FOLDER, "gift_log.json");
const FRAMES_FILE = path.join(DATA_FOLDER, "frames.json");
const FRAME_CATALOG_FILE = path.join(DATA_FOLDER, "frame_catalog.json");
const AGENCIES_FILE = path.join(DATA_FOLDER, "agencies.json");
const TREASURE_FILE = path.join(DATA_FOLDER, "treasure.json");
const ANNOUNCEMENTS_FILE = path.join(DATA_FOLDER, "announcements.json");
const CALLS_FILE = path.join(DATA_FOLDER, "calls.json");

function safeWrite(file, data) {
    try {
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
    } catch (err) {
        console.error(`❌ Failed to write ${file}:`, err.message);
    }
}
function safeRead(file, fallback) {
    try {
        if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
        console.error(`❌ Failed to read ${file}, using fallback:`, err.message);
    }
    return fallback;
}

function saveUsers() { safeWrite(USERS_FILE, users); }
function saveMessages() { safeWrite(MESSAGES_FILE, privateMessages); }
function saveRoomsToDisk() {
    const persistable = {};
    Object.values(rooms).forEach((r) => {
        persistable[r.roomId] = {
            roomId: r.roomId,
            roomName: r.roomName,
            hostId: r.hostId,
            hostName: r.hostName,
            adminIds: r.adminIds || [],
            background: r.background || null,
            agencyId: r.agencyId || null
        };
    });
    safeWrite(ROOMS_FILE, persistable);
}

let otpStore = {};

let users = safeRead(USERS_FILE, {});
Object.values(users).forEach((u) => {
    if (!Array.isArray(u.followersList)) u.followersList = [];
    if (!Array.isArray(u.followingList)) u.followingList = [];
    if (typeof u.diamonds !== "number") u.diamonds = 0;
    if (typeof u.banned !== "boolean") u.banned = false;
    if (typeof u.visitors !== "number") u.visitors = 0;
    if (typeof u.vipLevel !== "number") u.vipLevel = 0;
    if (typeof u.agencyId !== "string" && u.agencyId !== null) u.agencyId = null;
    if (typeof u.isHost !== "boolean") u.isHost = false;
    if (!u.activeFrame) u.activeFrame = null; // { frameId, expiresAt }
    if (!u.lastDailyRewardAt) u.lastDailyRewardAt = null;
    if (!u.lastWeeklyRewardAt) u.lastWeeklyRewardAt = null;
});

function generateUniqueUserId() {
    let id;
    const existingIds = new Set(Object.values(users).map((u) => u.userId));
    do {
        id = String(Math.floor(10000000 + Math.random() * 90000000)); // random 8-digit
    } while (existingIds.has(id));
    return id;
}

function findUserByUserId(userId) {
    const mobile = Object.keys(users).find((m) => users[m].userId === userId);
    if (!mobile) return null;
    return { mobile, user: users[mobile] };
}

// ---------- Private Messages ----------
let privateMessages = safeRead(MESSAGES_FILE, {});
function conversationKey(a, b) { return [a, b].sort().join("|"); }
// ---------- Gift Catalog ----------
const GIFT_CATALOG = [
  { id: "rose",        name: "Rose",          emoji: "🌹", price: 10,      animation: "rose" },
  { id: "heart",       name: "Heart",         emoji: "❤️", price: 20,      animation: "heart" },
  { id: "kiss",        name: "Kiss",          emoji: "😘", price: 50,      animation: "kiss" },
  { id: "cake",        name: "Cake",          emoji: "🎂", price: 100,     animation: "cake" },
  { id: "teddy",       name: "Teddy Bear",    emoji: "🧸", price: 200,     animation: "teddy" },
  { id: "ring",        name: "Diamond Ring",  emoji: "💍", price: 500,     animation: "ring" },
  { id: "crown",       name: "Royal Crown",   emoji: "👑", price: 1000,    animation: "crown" },
  { id: "diamond",     name: "Diamond",       emoji: "💎", price: 2000,    animation: "diamond" },
  { id: "sportscar",   name: "Sports Car",    emoji: "🏎️", price: 5000,    animation: "sportscar" },
  { id: "rocket",      name: "Rocket",        emoji: "🚀", price: 10000,   animation: "rocket" },
  { id: "helicopter",  name: "Helicopter",    emoji: "🚁", price: 20000,   animation: "helicopter" },
  { id: "jet",         name: "Private Jet",   emoji: "🛩️", price: 50000,   animation: "jet" },
  { id: "yacht",       name: "Luxury Yacht",  emoji: "🛥️", price: 100000,  animation: "yacht" },
  { id: "castle",      name: "Royal Castle",  emoji: "🏰", price: 200000,  animation: "castle" },
  { id: "dragon",      name: "Golden Dragon", emoji: "🐉", price: 500000,  animation: "dragon" },
  { id: "phoenix",     name: "Phoenix",       emoji: "🔥", price: 1000000, animation: "phoenix" }
];


function levelFromCoins(coins) {
    return Math.max(1, Math.floor(coins / 200) + 1);
}
function vipLevelFromDiamonds(diamonds) {
    if (diamonds >= 5000) return 5;
    if (diamonds >= 2000) return 4;
    if (diamonds >= 800) return 3;
    if (diamonds >= 300) return 2;
    if (diamonds >= 50) return 1;
    return 0;
}

// ==================================================
// NEW: LIVE ROOM TREASURE CHEST
// ==================================================
const CHEST_CONFIG_FILE = path.join(DATA_FOLDER, "chest_config.json");

// Cumulative diamonds gifted in-room (that day) needed to unlock each level.
// Admin can change these targets from the admin website.
let chestLevels = safeRead(CHEST_CONFIG_FILE, [
    { level: 1, target: 100000, rewardPool: [ { type: "coins", amount: 500 }, { type: "coins", amount: 1000 }, { type: "diamonds", amount: 200 } ] },
    { level: 2, target: 300000, rewardPool: [ { type: "coins", amount: 2000 }, { type: "diamonds", amount: 500 }, { type: "diamonds", amount: 800 } ] },
    { level: 3, target: 800000, rewardPool: [ { type: "diamonds", amount: 1500 }, { type: "diamonds", amount: 3000 }, { type: "coins", amount: 5000 } ] }
]);
function saveChestLevels() { safeWrite(CHEST_CONFIG_FILE, chestLevels); }

const CHEST_DAY_MS = 24 * 60 * 60 * 1000;

function freshChestState() {
    return { level: 1, contributed: 0, openedLevels: [], contributors: {}, resetAt: new Date(Date.now() + CHEST_DAY_MS).toISOString() };
}

// Lazily rolls a room's chest over to a fresh day if its reset time has passed.
// (No server-wide timer needed — checked whenever the chest is touched.)
function ensureChestFresh(room) {
    if (!room.treasureChest) room.treasureChest = freshChestState();
    if (new Date(room.treasureChest.resetAt).getTime() <= Date.now()) {
        room.treasureChest = freshChestState();
    }
    return room.treasureChest;
}

// Called whenever a gift is sent inside a room. Diamonds gifted count toward
// that room's chest. May open one or more levels in sequence if a big gift
// crosses more than one threshold at once.
function contributeToChest(room, userId, userName, diamondAmount) {
    if (!room || diamondAmount <= 0) return null;
    const chest = ensureChestFresh(room);
    chest.contributed += diamondAmount;
    chest.contributors[userId] = (chest.contributors[userId] || 0) + diamondAmount;

    const openedNow = [];
    while (chest.level <= chestLevels.length) {
        const cfg = chestLevels[chest.level - 1];
        if (!cfg || chest.contributed < cfg.target) break;
        const reward = cfg.rewardPool[crypto.randomInt(0, cfg.rewardPool.length)];
        chest.openedLevels.push(cfg.level);
        openedNow.push({ level: cfg.level, reward });
        chest.level += 1;
    }
    return openedNow.length ? openedNow : null;
}

function topChestContributors(chest, n) {
    return Object.entries(chest.contributors)
        .sort((a, b) => b[1] - a[1])
        .slice(0, n)
        .map(([userId, amount]) => {
            const found = findUserByUserId(userId);
            return { userId, name: found ? found.user.name : "User", amount };
        });
}

function applyChestReward(userId, reward) {
    const found = findUserByUserId(userId);
    if (!found) return;
    if (reward.type === "coins") {
        found.user.coins += reward.amount;
        found.user.level = levelFromCoins(found.user.coins);
        logTransaction(userId, "coins", reward.amount, "Treasure Chest reward");
    } else if (reward.type === "diamonds") {
        found.user.diamonds += reward.amount;
        found.user.vipLevel = vipLevelFromDiamonds(found.user.diamonds);
        logTransaction(userId, "diamonds", reward.amount, "Treasure Chest reward");
    }
}

app.get("/api/chest/config", (req, res) => {
    res.json({ success: true, levels: chestLevels });
});

app.post("/api/admin/chest/config", requireAdmin, (req, res) => {
    const { levels } = req.body;
    if (!Array.isArray(levels) || !levels.length) {
        return res.json({ success: false, message: "সঠিক levels array দাও" });
    }
    chestLevels = levels;
    saveChestLevels();
    console.log(`🎁 Chest levels updated by admin: ${levels.map((l) => l.target).join(", ")}`);
    res.json({ success: true, levels: chestLevels });
});

// ---------- Room role helpers ----------
function roleForUser(room, userId) {
    if (!room || !userId) return "member";
    if (room.hostId === userId) return "owner";
    if ((room.adminIds || []).includes(userId)) return "admin";
    return "member";
}
function isOwnerOrAdmin(room, userId) {
    return !!room && (room.hostId === userId || (room.adminIds || []).includes(userId));
}

// Push a fresh profile snapshot (name/photo/role) into whatever room a user is currently in
function syncProfileToRoom(userId) {
    const sid = socketsByUserId[userId];
    if (!sid) return;
    const s = io.sockets.sockets.get(sid);
    if (!s || !s.currentRoom) return;
    const room = rooms[s.currentRoom];
    if (!room) return;
    const found = findUserByUserId(userId);
    if (!found) return;
    const { name, photo } = found.user;
    room.onlineUsers.forEach((u) => { if (u.userId === userId) { u.userName = name; u.userPhoto = photo; } });
    room.seats.forEach((seat) => { if (seat && seat.userId === userId) { seat.userName = name; seat.userPhoto = photo; } });
    io.to(s.currentRoom).emit("room-state", room);
}

// ==================================================
// AUTH: Mobile + OTP
// ==================================================
app.post("/api/auth/send-otp", (req, res) => {
    try {
        const { mobile } = req.body;
        if (!mobile || mobile.length !== 10) {
            return res.json({ success: false, message: "10 digit mobile number দাও" });
        }
        const otp = Math.floor(100000 + Math.random() * 900000);
        otpStore[mobile] = otp;
        console.log(`\n========== ${APP_NAME} OTP ==========`);
        console.log(`Mobile: +91${mobile}`);
        console.log(`OTP: ${otp}`);
        console.log(`======================================\n`);
        res.json({ success: true, message: "OTP পাঠানো হয়েছে।" });
    } catch (err) {
        console.error("send-otp error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.post("/api/auth/verify-otp", (req, res) => {
    try {
        const { mobile, otp } = req.body;
        if (!otpStore[mobile] || otpStore[mobile] != otp) {
            return res.json({ success: false, message: "ভুল OTP" });
        }
        delete otpStore[mobile];
        if (users[mobile]) {
            if (users[mobile].banned) {
                return res.json({ success: false, message: "তোমার অ্যাকাউন্ট ব্যান করা হয়েছে" });
            }
            console.log(`✅ Old User Login: ${users[mobile].name} (ID: ${users[mobile].userId})`);
            return res.json({ success: true, user: users[mobile] });
        }
        const userId = generateUniqueUserId();
        const newUser = {
            userId,
            name: `User_${userId}`,
            mobile,
            photo: "",
            followers: 0,
            following: 0,
            followersList: [],
            followingList: [],
            visitors: 0,
            coins: 100,
            diamonds: 0,
            level: 1,
            vipLevel: 0,
            banned: false,
            agencyId: null,
            isHost: false,
            activeFrame: null,
            lastDailyRewardAt: null,
            lastWeeklyRewardAt: null
        };
        users[mobile] = newUser;
        saveUsers();
        console.log(`✅ New User Created: ${newUser.name} (ID: ${newUser.userId}), Mobile: ${mobile}`);
        res.json({ success: true, user: newUser });
    } catch (err) {
        console.error("verify-otp error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.post("/api/user/upload-photo", uploadPhoto.single("photo"), (req, res) => {
    try {
        const { mobile } = req.body;
        if (!req.file) return res.json({ success: false, message: "কোনো ছবি পাওয়া যায়নি" });
        if (!mobile || !users[mobile]) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
        const url = "/photos/" + req.file.filename;
        users[mobile].photo = url;
        saveUsers();
        console.log(`✅ Photo updated for ${users[mobile].name}`);
        syncProfileToRoom(users[mobile].userId);
        res.json({ success: true, url });
    } catch (err) {
        console.error("upload-photo error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.post("/api/user/update-profile", (req, res) => {
    try {
        const { mobile, name, bio } = req.body;
        if (!mobile || !users[mobile]) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
        if (name && name.trim()) users[mobile].name = name.trim();
        if (bio !== undefined) users[mobile].bio = bio;
        saveUsers();
        syncProfileToRoom(users[mobile].userId);
        res.json({ success: true, user: users[mobile] });
    } catch (err) {
        console.error("update-profile error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.get("/api/user/:mobile", (req, res) => {
    const u = users[req.params.mobile];
    if (!u) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    res.json({ success: true, user: u });
});

app.get("/api/user/by-id/:userId", (req, res) => {
    const found = findUserByUserId(req.params.userId);
    if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    const viewerId = req.query.viewerId;
    if (viewerId && viewerId !== found.user.userId) {
        found.user.visitors = (found.user.visitors || 0) + 1;
        saveUsers();
    }
    res.json({ success: true, user: found.user });
});

// ==================================================
// FOLLOW SYSTEM
// ==================================================
app.post("/api/user/follow", (req, res) => {
    try {
        const { mobile, targetUserId } = req.body;
        const me = users[mobile];
        if (!me) return res.json({ success: false, message: "লগইন তথ্য পাওয়া যায়নি" });
        const target = findUserByUserId(targetUserId);
        if (!target) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
        if (target.user.userId === me.userId) {
            return res.json({ success: false, message: "নিজেকে ফলো করা যাবে না" });
        }
        if (!me.followingList.includes(targetUserId)) {
            me.followingList.push(targetUserId);
            me.following = me.followingList.length;
        }
        if (!target.user.followersList.includes(me.userId)) {
            target.user.followersList.push(me.userId);
            target.user.followers = target.user.followersList.length;
        }
        saveUsers();
        res.json({ success: true, user: me });
    } catch (err) {
        console.error("follow error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.post("/api/user/unfollow", (req, res) => {
    try {
        const { mobile, targetUserId } = req.body;
        const me = users[mobile];
        if (!me) return res.json({ success: false, message: "লগইন তথ্য পাওয়া যায়নি" });
        const target = findUserByUserId(targetUserId);
        me.followingList = me.followingList.filter((id) => id !== targetUserId);
        me.following = me.followingList.length;
        if (target) {
            target.user.followersList = target.user.followersList.filter((id) => id !== me.userId);
            target.user.followers = target.user.followersList.length;
        }
        saveUsers();
        res.json({ success: true, user: me });
    } catch (err) {
        console.error("unfollow error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.get("/api/user/:mobile/following", (req, res) => {
    const me = users[req.params.mobile];
    if (!me) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    const list = me.followingList.map((id) => findUserByUserId(id)).filter(Boolean)
        .map((f) => ({ userId: f.user.userId, name: f.user.name, photo: f.user.photo }));
    res.json({ success: true, following: list });
});

app.get("/api/user/:mobile/followers", (req, res) => {
    const me = users[req.params.mobile];
    if (!me) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    const list = me.followersList.map((id) => findUserByUserId(id)).filter(Boolean)
        .map((f) => ({ userId: f.user.userId, name: f.user.name, photo: f.user.photo }));
    res.json({ success: true, followers: list });
});

// ==================================================
// GIFT SYSTEM
// ==================================================
app.get("/api/gifts/catalog", (req, res) => {
    res.json({ success: true, gifts: GIFT_CATALOG });
});

app.post("/api/gifts/send", (req, res) => {
    try {
        const { mobile, targetUserId, giftId, roomId } = req.body;
        const sender = users[mobile];
        if (!sender) return res.json({ success: false, message: "লগইন তথ্য পাওয়া যায়নি" });
        const gift = GIFT_CATALOG.find((g) => g.id === giftId);
        if (!gift) return res.json({ success: false, message: "গিফট পাওয়া যায়নি" });
        if (sender.coins < gift.price) {
            return res.json({ success: false, message: "পর্যাপ্ত কয়েন নেই" });
        }
        const target = findUserByUserId(targetUserId);
        if (!target) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
        sender.coins -= gift.price;
        sender.level = levelFromCoins(sender.coins);
        target.user.diamonds = (target.user.diamonds || 0) + gift.price;
        target.user.vipLevel = vipLevelFromDiamonds(target.user.diamonds);
        saveUsers();
        recordGiftLog({ fromUserId: sender.userId, fromName: sender.name, toUserId: targetUserId, toName: target.user.name, gift, roomId: roomId || null });
        logTransaction(sender.userId, "coins", -gift.price, `Gift sent: ${gift.name}`);
        logTransaction(targetUserId, "diamonds", gift.price, `Gift received: ${gift.name}`);
        creditAgencyCommission(targetUserId, gift.price);

        if (roomId && rooms[roomId]) {
            io.to(roomId).emit("gift-received", {
                fromUserId: sender.userId,
                fromName: sender.name,
                toUserId: targetUserId,
                gift
            });
            const opened = contributeToChest(rooms[roomId], sender.userId, sender.name, gift.price);
            if (opened) {
                opened.forEach((o) => {
                    const top = topChestContributors(rooms[roomId].treasureChest, 3);
                    const recipients = new Set([rooms[roomId].hostId, ...top.map((t) => t.userId)]);
                    recipients.forEach((uid) => applyChestReward(uid, o.reward));
                    saveUsers();
                    io.to(roomId).emit("chest-opened", {
                        level: o.level, reward: o.reward, topContributors: top,
                        chest: rooms[roomId].treasureChest
                    });
                });
            }
        }
        console.log(`🎁 ${sender.name} sent ${gift.name} to ${target.user.name}`);
        res.json({ success: true, user: sender });
    } catch (err) {
        console.error("gift send error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

// ==================================================
// PRIVATE MESSAGE
// ==================================================
app.get("/api/messages/thread/:userIdA/:userIdB", (req, res) => {
    const key = conversationKey(req.params.userIdA, req.params.userIdB);
    res.json({ success: true, messages: privateMessages[key] || [] });
});

app.post("/api/messages/send", (req, res) => {
    try {
        const { fromUserId, toUserId, message } = req.body;
        if (!fromUserId || !toUserId || !message) {
            return res.json({ success: false, message: "তথ্য অসম্পূর্ণ" });
        }
        const key = conversationKey(fromUserId, toUserId);
        if (!privateMessages[key]) privateMessages[key] = [];
        const msg = {
            from: fromUserId,
            to: toUserId,
            message,
            time: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
        };
        privateMessages[key].push(msg);
        saveMessages();
        const targetSocketId = socketsByUserId[toUserId];
        if (targetSocketId) {
            io.to(targetSocketId).emit("new-private-message", msg);
        }
        res.json({ success: true, message: msg });
    } catch (err) {
        console.error("private message error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.get("/api/messages/inbox/:userId", (req, res) => {
    const userId = req.params.userId;
    const conversations = Object.keys(privateMessages)
        .filter((key) => key.split("_").includes(userId))
        .map((key) => {
            const msgs = privateMessages[key];
            const last = msgs[msgs.length - 1];
            const otherUserId = key.split("_").find((id) => id !== userId);
            const other = findUserByUserId(otherUserId);
            return {
                otherUserId,
                otherName: other ? other.user.name : "Unknown",
                otherPhoto: other ? other.user.photo : "",
                lastMessage: last ? last.message : "",
                time: last ? last.time : ""
            };
        });
    res.json({ success: true, conversations });
});

// ==================================================
// ROOMS
// ==================================================
let rooms = {};
const savedRooms = safeRead(ROOMS_FILE, null);
if (savedRooms) {
    Object.values(savedRooms).forEach((r) => {
        rooms[r.roomId] = {
            ...r,
            adminIds: r.adminIds || [],
            lockedSeats: [],
            background: r.background || null,
            agencyId: r.agencyId || null,
            seats: Array(8).fill(null),
            onlineUsers: [],
            messages: [],
            music: { url: null, name: null, playing: false },
            treasureChest: r.treasureChest || freshChestState()
        };
    });
} else {
    rooms = {
        "10000001": {
            roomId: "10000001",
            roomName: "Room 1",
            hostId: "501",
            hostName: "User_501",
            adminIds: [],
            lockedSeats: [],
            background: null,
            agencyId: null,
            seats: Array(8).fill(null),
            onlineUsers: [],
            messages: [],
            music: { url: null, name: null, playing: false },
            treasureChest: freshChestState()
        }
    };
}

function broadcastRoomList() {
    const roomList = Object.values(rooms).map((r) => ({
        roomId: r.roomId,
        roomName: r.roomName,
        hostName: r.hostName,
        hostId: r.hostId,
        onlineCount: r.onlineUsers.length
    }));
    io.emit("room-list", roomList);
}

app.post("/api/room/create", (req, res) => {
    try {
        const { roomName, userId, userName } = req.body;
        if (!userId || !userName) {
            return res.json({ success: false, message: "লগইন তথ্য পাওয়া যায়নি" });
        }
        const already = Object.values(rooms).find((r) => r.hostId === userId);
        if (already) {
            return res.json({
                success: false,
                message: "তুমি ইতিমধ্যে একটি রুমের মালিক। নতুন রুম খুলতে হলে আগের রুমটা আগে বন্ধ করো।",
                existingRoomId: already.roomId
            });
        }
        const roomId = Date.now().toString();
        rooms[roomId] = {
            roomId,
            roomName: roomName && roomName.trim() ? roomName.trim() : `${userName} এর রুম`,
            hostId: userId,
            hostName: userName,
            adminIds: [],
            lockedSeats: [],
            background: null,
            agencyId: null,
            seats: Array(8).fill(null),
            onlineUsers: [],
            messages: [],
            music: { url: null, name: null, playing: false },
            treasureChest: freshChestState()
        };
        console.log(`✅ Room Created: "${rooms[roomId].roomName}" (${roomId}) by ${userName} (${userId})`);
        saveRoomsToDisk();
        broadcastRoomList();
        res.json({ success: true, room: rooms[roomId] });
    } catch (err) {
        console.error("room create error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.get("/api/room/list", (req, res) => {
    const roomList = Object.values(rooms).map((r) => ({
        roomId: r.roomId,
        roomName: r.roomName,
        hostName: r.hostName,
        hostId: r.hostId,
        onlineCount: r.onlineUsers.length
    }));
    res.json({ success: true, rooms: roomList });
});

app.post("/api/music/upload", upload.single("music"), (req, res) => {
    if (!req.file) return res.json({ success: false, message: "কোনো মিউজিক ফাইল পাওয়া যায়নি" });
    res.json({ success: true, url: "/music/" + req.file.filename, name: req.file.originalname });
});

app.post("/api/room/background/upload", uploadBg.single("background"), (req, res) => {
    if (!req.file) return res.json({ success: false, message: "কোনো ছবি পাওয়া যায়নি" });
    res.json({ success: true, url: "/backgrounds/" + req.file.filename });
});

// ==================================================
// ADMIN PANEL (auth + core, existing)
// ==================================================
function requireAdmin(req, res, next) {
    const token = req.headers["x-admin-token"];
    if (!token || !adminSessions.has(token)) {
        return res.status(401).json({ success: false, message: "Admin login লাগবে" });
    }
    next();
}

app.post("/api/admin/login", (req, res) => {
    const { username, password } = req.body;
    if (username === ADMIN_USERNAME && password === ADMIN_PASSWORD) {
        const token = crypto.randomBytes(24).toString("hex");
        adminSessions.add(token);
        console.log(`✅ Admin logged in: ${username}`);
        return res.json({ success: true, token });
    }
    res.json({ success: false, message: "ভুল username/password" });
});

app.post("/api/admin/logout", requireAdmin, (req, res) => {
    adminSessions.delete(req.headers["x-admin-token"]);
    res.json({ success: true });
});

app.get("/api/admin/stats", requireAdmin, (req, res) => {
    const totalUsers = Object.keys(users).length;
    const totalRooms = Object.keys(rooms).length;
    const onlineCount = Object.values(rooms).reduce((sum, r) => sum + r.onlineUsers.length, 0);
    const bannedCount = Object.values(users).filter((u) => u.banned).length;
    res.json({ success: true, stats: { totalUsers, totalRooms, onlineCount, bannedCount } });
});

app.get("/api/admin/users", requireAdmin, (req, res) => {
    const list = Object.values(users).map((u) => ({
        userId: u.userId, name: u.name, mobile: u.mobile, coins: u.coins,
        diamonds: u.diamonds, level: u.level, vipLevel: u.vipLevel, banned: !!u.banned,
        agencyId: u.agencyId || null, isHost: !!u.isHost, verified: !!u.verified
    }));
    res.json({ success: true, users: list });
});

app.post("/api/admin/users/:mobile/ban", requireAdmin, (req, res) => {
    const { mobile } = req.params;
    const { banned } = req.body;
    if (!users[mobile]) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    users[mobile].banned = !!banned;
    saveUsers();
    if (banned) {
        const sid = socketsByUserId[users[mobile].userId];
        if (sid) {
            const s = io.sockets.sockets.get(sid);
            if (s) {
                s.emit("room-error", { message: "তোমার অ্যাকাউন্ট ব্যান করা হয়েছে" });
                s.disconnect(true);
            }
        }
    }
    console.log(`⛔ ${users[mobile].name} banned=${!!banned} (by admin)`);
    res.json({ success: true, user: users[mobile] });
});

app.post("/api/admin/users/:mobile/coins", requireAdmin, (req, res) => {
    const { mobile } = req.params;
    const { coins } = req.body;
    if (!users[mobile]) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    if (typeof coins !== "number" || coins < 0) {
        return res.json({ success: false, message: "সঠিক coin সংখ্যা দাও" });
    }
    const diff = coins - users[mobile].coins;
    users[mobile].coins = coins;
    users[mobile].level = levelFromCoins(coins);
    saveUsers();
    logTransaction(users[mobile].userId, "coins", diff, "Admin adjustment");
    console.log(`💰 ${users[mobile].name} coins set to ${coins} (by admin)`);
    res.json({ success: true, user: users[mobile] });
});

app.get("/api/admin/rooms", requireAdmin, (req, res) => {
    const list = Object.values(rooms).map((r) => ({
        roomId: r.roomId, roomName: r.roomName, hostName: r.hostName,
        hostId: r.hostId, onlineCount: r.onlineUsers.length, roomLocked: !!r.roomLocked
    }));
    res.json({ success: true, rooms: list });
});

app.delete("/api/admin/rooms/:roomId", requireAdmin, (req, res) => {
    const { roomId } = req.params;
    const room = rooms[roomId];
    if (!room) return res.json({ success: false, message: "রুম পাওয়া যায়নি" });
    io.to(roomId).emit("room-error", { message: "এডমিন এই রুমটি বন্ধ করে দিয়েছে" });
    io.socketsLeave(roomId);
    delete rooms[roomId];
    saveRoomsToDisk();
    broadcastRoomList();
    console.log(`🗑️ Room "${room.roomName}" (${roomId}) deleted by admin`);
    res.json({ success: true });
});

app.post("/api/admin/rooms/:roomId/lock", requireAdmin, (req, res) => {
    const { roomId } = req.params;
    const { locked } = req.body;
    const room = rooms[roomId];
    if (!room) return res.json({ success: false, message: "রুম পাওয়া যায়নি" });
    room.roomLocked = !!locked;
    if (room.roomLocked) {
        io.to(roomId).emit("room-error", { message: "এডমিন এই রুমটি সাময়িকভাবে লক করে দিয়েছে" });
    }
    console.log(`🔒 Room "${room.roomName}" (${roomId}) locked=${room.roomLocked} (by admin)`);
    res.json({ success: true, roomLocked: room.roomLocked });
});

app.delete("/api/admin/users/:mobile", requireAdmin, (req, res) => {
    const { mobile } = req.params;
    if (!users[mobile]) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    const userId = users[mobile].userId;
    delete users[mobile];
    saveUsers();
    const sid = socketsByUserId[userId];
    if (sid) {
        const s = io.sockets.sockets.get(sid);
        if (s) { s.emit("room-error", { message: "তোমার অ্যাকাউন্ট মুছে ফেলা হয়েছে" }); s.disconnect(true); }
    }
    console.log(`🗑️ User ${mobile} (${userId}) deleted by admin`);
    res.json({ success: true });
});

app.post("/api/admin/users/:mobile/verify", requireAdmin, (req, res) => {
    const { mobile } = req.params;
    const { verified } = req.body;
    if (!users[mobile]) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    users[mobile].verified = !!verified;
    saveUsers();
    console.log(`✔️ ${users[mobile].name} verified=${!!verified} (by admin)`);
    res.json({ success: true, user: users[mobile] });
});

app.get("/api/admin/live", requireAdmin, (req, res) => {
    const activeRooms = Object.values(rooms)
        .filter((r) => r.onlineUsers.length > 0)
        .map((r) => ({
            roomId: r.roomId, roomName: r.roomName, hostName: r.hostName,
            onlineCount: r.onlineUsers.length,
            onlineUsers: r.onlineUsers.map((u) => ({ userId: u.userId, userName: u.userName }))
        }));
    const totalOnline = Object.keys(socketsByUserId).length;
    res.json({ success: true, totalOnline, activeRooms });
});

// ==================================================
// NEW: WALLET · TRANSACTIONS · EXCHANGE
// ==================================================
let transactions = safeRead(TRANSACTIONS_FILE, []); // { id, userId, currency, amount, note, time }
let exchanges = safeRead(EXCHANGES_FILE, []);        // { id, userId, diamonds, coinsRequested, status, note, time }
function saveTransactions() { safeWrite(TRANSACTIONS_FILE, transactions); }
function saveExchanges() { safeWrite(EXCHANGES_FILE, exchanges); }
function logTransaction(userId, currency, amount, note) {
    transactions.push({
        id: crypto.randomBytes(8).toString("hex"),
        userId, currency, amount, note,
        time: new Date().toISOString()
    });
    if (transactions.length > 20000) transactions = transactions.slice(-20000); // keep file bounded
    saveTransactions();
}

app.get("/api/wallet/:userId", (req, res) => {
    const found = findUserByUserId(req.params.userId);
    if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    res.json({ success: true, coins: found.user.coins, diamonds: found.user.diamonds });
});

app.get("/api/wallet/:userId/transactions", (req, res) => {
    const list = transactions.filter((t) => t.userId === req.params.userId).slice(-200).reverse();
    res.json({ success: true, transactions: list });
});

app.post("/api/wallet/exchange/request", (req, res) => {
    try {
        const { userId, diamonds, note } = req.body;
        const found = findUserByUserId(userId);
        if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
        const amt = Math.floor(Number(diamonds) || 0);
        if (amt <= 0 || amt > found.user.diamonds) {
            return res.json({ success: false, message: "সঠিক Diamond পরিমাণ দাও" });
        }
        const request = {
            id: crypto.randomBytes(8).toString("hex"),
            userId, userName: found.user.name,
            diamonds: amt, status: "pending", note: note || "",
            time: new Date().toISOString()
        };
        exchanges.push(request);
        saveExchanges();
        console.log(`💱 Exchange requested: ${found.user.name} wants to exchange ${amt} diamonds`);
        res.json({ success: true, request });
    } catch (err) {
        console.error("exchange request error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.get("/api/wallet/:userId/exchanges", (req, res) => {
    const list = exchanges.filter((e) => e.userId === req.params.userId).slice().reverse();
    res.json({ success: true, exchanges: list });
});

app.get("/api/admin/exchanges", requireAdmin, (req, res) => {
    res.json({ success: true, exchanges: exchanges.slice().reverse() });
});

app.post("/api/admin/exchanges/:id/decide", requireAdmin, (req, res) => {
    try {
        const { id } = req.params;
        const { approve, adminNote } = req.body;
        const request = exchanges.find((e) => e.id === id);
        if (!request) return res.json({ success: false, message: "Request পাওয়া যায়নি" });
        if (request.status !== "pending") return res.json({ success: false, message: "এই Request আগেই সিদ্ধান্ত হয়ে গেছে" });
        const found = findUserByUserId(request.userId);
        if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
        if (approve) {
            if (found.user.diamonds < request.diamonds) {
                return res.json({ success: false, message: "ইউজারের পর্যাপ্ত Diamond নেই" });
            }
            found.user.diamonds -= request.diamonds;
            saveUsers();
            logTransaction(request.userId, "diamonds", -request.diamonds, "Exchange approved");
            request.status = "approved";
        } else {
            request.status = "rejected";
        }
        request.adminNote = adminNote || "";
        request.decidedAt = new Date().toISOString();
        saveExchanges();
        console.log(`💱 Exchange ${request.id} ${request.status} by admin`);
        res.json({ success: true, request });
    } catch (err) {
        console.error("exchange decide error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

// ==================================================
// NEW: GIFT BANNER / 7-DAY GIFT HISTORY
// ==================================================
let giftLog = safeRead(GIFTLOG_FILE, []); // { fromUserId, fromName, toUserId, toName, gift, roomId, time }
function saveGiftLog() { safeWrite(GIFTLOG_FILE, giftLog); }
function recordGiftLog(entry) {
    giftLog.push({ ...entry, time: new Date().toISOString() });
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    giftLog = giftLog.filter((g) => new Date(g.time).getTime() >= cutoff);
    saveGiftLog();
}
app.get("/api/gifts/history", (req, res) => {
    const { roomId } = req.query;
    let list = giftLog;
    if (roomId) list = list.filter((g) => g.roomId === roomId);
    res.json({ success: true, gifts: list.slice().reverse() });
});

// ==================================================
// NEW: TREASURE BOX / DAILY & WEEKLY REWARDS
// ==================================================
const DAILY_REWARD_POOL = [10, 15, 20, 25, 50, 100]; // coins, random pick = "Lucky Box"
const WEEKLY_REWARD_POOL = [100, 150, 200, 300, 500];

app.get("/api/treasure/status/:userId", (req, res) => {
    const found = findUserByUserId(req.params.userId);
    if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const weekMs = 7 * dayMs;
    const dailyReady = !found.user.lastDailyRewardAt || (now - new Date(found.user.lastDailyRewardAt).getTime()) >= dayMs;
    const weeklyReady = !found.user.lastWeeklyRewardAt || (now - new Date(found.user.lastWeeklyRewardAt).getTime()) >= weekMs;
    res.json({ success: true, dailyReady, weeklyReady });
});

app.post("/api/treasure/claim-daily", (req, res) => {
    try {
        const { userId } = req.body;
        const found = findUserByUserId(userId);
        if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
        const now = Date.now();
        const dayMs = 24 * 60 * 60 * 1000;
        if (found.user.lastDailyRewardAt && (now - new Date(found.user.lastDailyRewardAt).getTime()) < dayMs) {
            return res.json({ success: false, message: "আজকের Daily Reward ইতিমধ্যে নেওয়া হয়েছে" });
        }
        const reward = DAILY_REWARD_POOL[crypto.randomInt(0, DAILY_REWARD_POOL.length)];
        found.user.coins += reward;
        found.user.level = levelFromCoins(found.user.coins);
        found.user.lastDailyRewardAt = new Date().toISOString();
        saveUsers();
        logTransaction(userId, "coins", reward, "Daily Treasure Box");
        res.json({ success: true, reward, coins: found.user.coins });
    } catch (err) {
        console.error("claim-daily error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.post("/api/treasure/claim-weekly", (req, res) => {
    try {
        const { userId } = req.body;
        const found = findUserByUserId(userId);
        if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
        const now = Date.now();
        const weekMs = 7 * 24 * 60 * 60 * 1000;
        if (found.user.lastWeeklyRewardAt && (now - new Date(found.user.lastWeeklyRewardAt).getTime()) < weekMs) {
            return res.json({ success: false, message: "এই সপ্তাহের Reward ইতিমধ্যে নেওয়া হয়েছে" });
        }
        const reward = WEEKLY_REWARD_POOL[crypto.randomInt(0, WEEKLY_REWARD_POOL.length)];
        found.user.coins += reward;
        found.user.level = levelFromCoins(found.user.coins);
        found.user.lastWeeklyRewardAt = new Date().toISOString();
        saveUsers();
        logTransaction(userId, "coins", reward, "Weekly Treasure Box");
        res.json({ success: true, reward, coins: found.user.coins });
    } catch (err) {
        console.error("claim-weekly error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

// ==================================================
// NEW: FRAME SYSTEM
// ==================================================
let frameCatalog = safeRead(FRAME_CATALOG_FILE, [
    { id: "frame_gold", name: "Gold Frame", url: "", vipOnly: false },
    { id: "frame_vip", name: "VIP Frame", url: "", vipOnly: true }
]);
function saveFrameCatalog() { safeWrite(FRAME_CATALOG_FILE, frameCatalog); }

app.get("/api/frames/catalog", (req, res) => {
    res.json({ success: true, frames: frameCatalog });
});

app.post("/api/admin/frames/upload", requireAdmin, uploadFrame.single("frame"), (req, res) => {
    if (!req.file) return res.json({ success: false, message: "কোনো ছবি পাওয়া যায়নি" });
    res.json({ success: true, url: "/frames/" + req.file.filename });
});

app.post("/api/admin/frames/catalog", requireAdmin, (req, res) => {
    const { id, name, url, vipOnly } = req.body;
    if (!id || !name) return res.json({ success: false, message: "id ও name দরকার" });
    const existingIdx = frameCatalog.findIndex((f) => f.id === id);
    const entry = { id, name, url: url || "", vipOnly: !!vipOnly };
    if (existingIdx >= 0) frameCatalog[existingIdx] = entry; else frameCatalog.push(entry);
    saveFrameCatalog();
    res.json({ success: true, frames: frameCatalog });
});

app.post("/api/admin/frames/send", requireAdmin, (req, res) => {
    try {
        const { targetUserId, frameId, expiryDays } = req.body;
        const found = findUserByUserId(targetUserId);
        const frame = frameCatalog.find((f) => f.id === frameId);
        if (!found || !frame) return res.json({ success: false, message: "ইউজার বা Frame পাওয়া যায়নি" });
        const expiresAt = expiryDays ? new Date(Date.now() + Number(expiryDays) * 24 * 60 * 60 * 1000).toISOString() : null;
        found.user.activeFrame = { frameId, expiresAt };
        saveUsers();
        syncProfileToRoom(targetUserId);
        console.log(`🖼️ Frame "${frame.name}" sent to ${found.user.name}${expiresAt ? " until " + expiresAt : " (permanent)"}`);
        res.json({ success: true, activeFrame: found.user.activeFrame });
    } catch (err) {
        console.error("frame send error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.get("/api/frames/mine/:userId", (req, res) => {
    const found = findUserByUserId(req.params.userId);
    if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    let active = found.user.activeFrame;
    if (active && active.expiresAt && new Date(active.expiresAt).getTime() < Date.now()) {
        active = null;
        found.user.activeFrame = null;
        saveUsers();
    }
    res.json({ success: true, activeFrame: active });
});

// ==================================================
// NEW: AGENCY SYSTEM
// ==================================================
let agencies = safeRead(AGENCIES_FILE, {}); // agencyId -> { agencyId, name, ownerUserId, hostIds: [], commissionRate, createdAt }
function saveAgencies() { safeWrite(AGENCIES_FILE, agencies); }

function creditAgencyCommission(hostUserId, diamondAmount) {
    const found = findUserByUserId(hostUserId);
    if (!found || !found.user.agencyId) return;
    const agency = agencies[found.user.agencyId];
    if (!agency) return;
    const rate = typeof agency.commissionRate === "number" ? agency.commissionRate : 0.3;
    const commission = Math.floor(diamondAmount * rate);
    if (commission <= 0) return;
    agency.earnedDiamonds = (agency.earnedDiamonds || 0) + commission;
    agency.dailyStats = agency.dailyStats || {};
    const today = new Date().toISOString().slice(0, 10);
    agency.dailyStats[today] = (agency.dailyStats[today] || 0) + commission;
    saveAgencies();
}

app.post("/api/admin/agency/create", requireAdmin, (req, res) => {
    try {
        const { name, ownerUserId, commissionRate } = req.body;
        const found = findUserByUserId(ownerUserId);
        if (!name || !found) return res.json({ success: false, message: "নাম বা Owner সঠিক নয়" });
        const agencyId = crypto.randomBytes(6).toString("hex");
        agencies[agencyId] = {
            agencyId, name, ownerUserId,
            hostIds: [], commissionRate: typeof commissionRate === "number" ? commissionRate : 0.3,
            earnedDiamonds: 0, dailyStats: {}, createdAt: new Date().toISOString()
        };
        found.user.agencyId = agencyId;
        saveUsers();
        saveAgencies();
        console.log(`🏢 Agency "${name}" created for ${found.user.name}`);
        res.json({ success: true, agency: agencies[agencyId] });
    } catch (err) {
        console.error("agency create error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.get("/api/admin/agency/list", requireAdmin, (req, res) => {
    res.json({ success: true, agencies: Object.values(agencies) });
});

app.post("/api/admin/agency/assign-host", requireAdmin, (req, res) => {
    try {
        const { agencyId, hostUserId } = req.body;
        const agency = agencies[agencyId];
        const found = findUserByUserId(hostUserId);
        if (!agency || !found) return res.json({ success: false, message: "Agency বা Host পাওয়া যায়নি" });
        if (!agency.hostIds.includes(hostUserId)) agency.hostIds.push(hostUserId);
        found.user.agencyId = agencyId;
        found.user.isHost = true;
        saveUsers();
        saveAgencies();
        res.json({ success: true, agency });
    } catch (err) {
        console.error("agency assign-host error:", err);
        res.status(500).json({ success: false, message: "সার্ভার এরর" });
    }
});

app.get("/api/agency/mine/:userId", (req, res) => {
    const found = findUserByUserId(req.params.userId);
    if (!found) return res.json({ success: false, message: "ইউজার পাওয়া যায়নি" });
    if (!found.user.agencyId || !agencies[found.user.agencyId]) {
        return res.json({ success: true, agency: null }); // client hides Agency Center menu when null
    }
    const agency = agencies[found.user.agencyId];
    const isOwner = agency.ownerUserId === found.user.userId;
    const hosts = isOwner ? agency.hostIds.map((id) => {
        const h = findUserByUserId(id);
        return h ? { userId: h.user.userId, name: h.user.name, coins: h.user.coins, diamonds: h.user.diamonds } : null;
    }).filter(Boolean) : null;
    res.json({ success: true, agency: { ...agency, hosts, isOwner } });
});

// ==================================================
// NEW: ANNOUNCEMENTS
// ==================================================
let announcements = safeRead(ANNOUNCEMENTS_FILE, []);
function saveAnnouncements() { safeWrite(ANNOUNCEMENTS_FILE, announcements); }
app.get("/api/announcements", (req, res) => {
    res.json({ success: true, announcements: announcements.slice().reverse().slice(0, 20) });
});

app.post("/api/admin/announcements", requireAdmin, (req, res) => {
    const { text } = req.body;
    if (!text || !text.trim()) return res.json({ success: false, message: "টেক্সট দরকার" });
    const entry = { id: crypto.randomBytes(6).toString("hex"), text: text.trim(), time: new Date().toISOString() };
    announcements.push(entry);
    saveAnnouncements();
    io.emit("announcement", entry);
    res.json({ success: true, announcement: entry });
});

// ==================================================
// NEW: 1-ON-1 VOICE / VIDEO CALL
// ==================================================
let callLog = safeRead(CALLS_FILE, []); // { id, callerId, callerName, calleeId, calleeName, callType, status, startedAt, connectedAt, endedAt, durationSec }
function saveCallLog() { safeWrite(CALLS_FILE, callLog); }

let activeCalls = {};       // callId -> { callerId, callerSocketId, calleeId, calleeSocketId, callType, status, timeoutTimer, connectedAt }
let callsByUserId = {};     // userId -> callId  (a user can only be in one call at a time)

function endActiveCall(callId, finalStatus) {
    const call = activeCalls[callId];
    if (!call) return;
    if (call.timeoutTimer) clearTimeout(call.timeoutTimer);

    const entryIdx = callLog.findIndex((c) => c.id === callId);
    if (entryIdx >= 0) {
        callLog[entryIdx].status = finalStatus;
        callLog[entryIdx].endedAt = new Date().toISOString();
        if (call.connectedAt) {
            callLog[entryIdx].durationSec = Math.round((Date.now() - call.connectedAt) / 1000);
        }
        saveCallLog();
    }

    delete callsByUserId[call.callerId];
    delete callsByUserId[call.calleeId];
    delete activeCalls[callId];
}

app.get("/api/calls/history/:userId", (req, res) => {
    const userId = req.params.userId;
    const list = callLog
        .filter((c) => c.callerId === userId || c.calleeId === userId)
        .slice(-100)
        .reverse();
    res.json({ success: true, calls: list });
});

// ==================================================
// SOCKET.IO
// ==================================================
io.on("connection", (socket) => {
    console.log("✅ Socket Connected:", socket.id);

    socket.on("get-rooms", () => {
        const roomList = Object.values(rooms).map((r) => ({
            roomId: r.roomId, roomName: r.roomName, hostName: r.hostName,
            hostId: r.hostId, onlineCount: r.onlineUsers.length
        }));
        socket.emit("room-list", roomList);
    });

    socket.on("join-room", (data) => {
        try {
            const { roomId, userId, userName, userPhoto } = data;
            const room = rooms[roomId];
            if (!room) {
                socket.emit("room-error", { message: "রুম খুঁজে পাওয়া যায়নি" });
                return;
            }
            const userRecord = Object.values(users).find((u) => u.userId === userId);
            if (userRecord && userRecord.banned) {
                socket.emit("room-error", { message: "তোমার অ্যাকাউন্ট ব্যান করা হয়েছে" });
                return;
            }
            if (room.roomLocked && room.hostId !== userId) {
                socket.emit("room-error", { message: "এডমিন এই রুমটি লক করে রেখেছে" });
                return;
            }
            if (pendingDisconnects[userId]) {
                clearTimeout(pendingDisconnects[userId].timer);
                delete pendingDisconnects[userId];
            }

            // ---- Fix: one live session per userId. If an older socket is still
            // registered for this same user (e.g. a stale tab, or a reconnect
            // that raced ahead of the old connection's disconnect event),
            // force it out first so seat/voice state never gets split across
            // two live sockets for the same person. ----
            const priorSid = socketsByUserId[userId];
            if (priorSid && priorSid !== socket.id) {
                const priorSocket = io.sockets.sockets.get(priorSid);
                if (priorSocket) {
                    priorSocket.emit("room-error", { message: "অন্য জায়গায় লগইন হয়েছে, এই সেশন বন্ধ হচ্ছে" });
                    priorSocket.disconnect(true);
                }
            }

            socket.join(roomId);
            socket.userId = userId;
            socket.userName = userName;
            socket.userPhoto = userPhoto;
            socket.currentRoom = roomId;
            socketsByUserId[userId] = socket.id;
            room.seats.forEach((seat) => {
                if (seat && seat.userId === userId) seat.socketId = socket.id;
            });
            const role = roleForUser(room, userId);
            const existingIdx = room.onlineUsers.findIndex((u) => u.userId === userId);
            const entry = { userId, userName, userPhoto, socketId: socket.id, role };
            if (existingIdx >= 0) room.onlineUsers[existingIdx] = entry;
            else room.onlineUsers.push(entry);
            ensureChestFresh(room);
            console.log(`✅ ${userName} joined "${room.roomName}"`);
            io.to(roomId).emit("room-state", room);
            io.to(roomId).emit("user-count", { count: room.onlineUsers.length });
            broadcastRoomList();
        } catch (err) {
            console.error("join-room error:", err);
            socket.emit("room-error", { message: "রুমে যোগ দিতে সমস্যা হয়েছে" });
        }
    });

    socket.on("leave-room", (data) => {
        try {
            const { roomId, userId } = data;
            socket.leave(roomId);
            const room = rooms[roomId];
            if (room) {
                room.seats.forEach((seat, i) => {
                    if (seat && seat.userId === userId) {
                        room.seats[i] = null;
                        io.to(roomId).emit("seat-update", { seatNumber: i + 1, action: "leave" });
                    }
                });
                room.onlineUsers = room.onlineUsers.filter((u) => u.userId !== userId);
                io.to(roomId).emit("user-count", { count: room.onlineUsers.length });
                broadcastRoomList();
            }
            socket.currentRoom = null;
        } catch (err) {
            console.error("leave-room error:", err);
        }
    });

    socket.on("take-seat", (data) => {
        try {
            const { roomId, seatNumber } = data;
            const room = rooms[roomId];
            if (!room) return;
            const role = roleForUser(room, socket.userId);
            if ((room.lockedSeats || []).includes(seatNumber) && role === "member") {
                socket.emit("room-error", { message: "এই সিটটি লক করা আছে" });
                return;
            }

            // ---- Fix: seat-change should never look like a departure. ----
            // Previously this cleared the old seat with its own "leave" broadcast,
            // which made every other client tear down the WebRTC voice connection
            // to this user (as if they'd left the room) even though they only
            // moved seats. Now we fold the old-seat clear into the SAME "take"
            // event via oldSeatNumber, so clients update seat UI without ever
            // treating it as a disconnect.
            let oldSeatNumber = null;
            room.seats.forEach((seat, i) => {
                if (seat && seat.userId === socket.userId) {
                    oldSeatNumber = i + 1;
                    room.seats[i] = null;
                }
            });

            room.seats[seatNumber - 1] = {
                userId: socket.userId,
                userName: socket.userName,
                userPhoto: socket.userPhoto,
                socketId: socket.id,
                role
            };
            console.log(`✅ ${socket.userName} took seat ${seatNumber}`);
            io.to(roomId).emit("seat-update", {
                seatNumber, action: "take", oldSeatNumber,
                userName: socket.userName, userPhoto: socket.userPhoto,
                userId: socket.userId, socketId: socket.id, role
            });
            // Full room-state too, so every client's seat grid is guaranteed
            // consistent even if an individual "seat-update" patch was missed.
            io.to(roomId).emit("room-state", room);
            socket.to(roomId).emit("user-started-talking", { userId: socket.userId });
        } catch (err) {
            console.error("take-seat error:", err);
        }
    });

    socket.on("send-message", (data) => {
        try {
            const { roomId, message } = data;
            if (!rooms[roomId]) return;
            const msg = {
                userId: socket.userId, userName: socket.userName, message,
                time: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
            };
            rooms[roomId].messages.push(msg);
            io.to(roomId).emit("new-message", msg);
        } catch (err) {
            console.error("send-message error:", err);
        }
    });

    socket.on("send-gift", (data) => {
        try {
            const { roomId, targetUserId, giftId } = data;
            const sender = Object.values(users).find((u) => u.userId === socket.userId);
            const gift = GIFT_CATALOG.find((g) => g.id === giftId);
            if (!sender || !gift) return;
            if (sender.coins < gift.price) {
                socket.emit("room-error", { message: "পর্যাপ্ত কয়েন নেই" });
                return;
            }
            const target = findUserByUserId(targetUserId);
            sender.coins -= gift.price;
            sender.level = levelFromCoins(sender.coins);
            if (target) {
                target.user.diamonds = (target.user.diamonds || 0) + gift.price;
                target.user.vipLevel = vipLevelFromDiamonds(target.user.diamonds);
            }
            saveUsers();
            recordGiftLog({ fromUserId: sender.userId, fromName: sender.name, toUserId: targetUserId, toName: target ? target.user.name : "Unknown", gift, roomId: roomId || null });
            logTransaction(sender.userId, "coins", -gift.price, `Gift sent: ${gift.name}`);
            if (target) {
                logTransaction(targetUserId, "diamonds", gift.price, `Gift received: ${gift.name}`);
                creditAgencyCommission(targetUserId, gift.price);
            }
            io.to(roomId).emit("gift-received", {
                fromUserId: sender.userId, fromName: sender.name,
                toUserId: targetUserId, gift
            });
            if (rooms[roomId]) {
                const opened = contributeToChest(rooms[roomId], sender.userId, sender.name, gift.price);
                if (opened) {
                    opened.forEach((o) => {
                        const top = topChestContributors(rooms[roomId].treasureChest, 3);
                        const recipients = new Set([rooms[roomId].hostId, ...top.map((t) => t.userId)]);
                        recipients.forEach((uid) => applyChestReward(uid, o.reward));
                        saveUsers();
                        io.to(roomId).emit("chest-opened", {
                            level: o.level, reward: o.reward, topContributors: top,
                            chest: rooms[roomId].treasureChest
                        });
                    });
                }
            }
        } catch (err) {
            console.error("send-gift error:", err);
        }
    });

    socket.on("music-update", (data) => {
        try {
            const { roomId, url, name, playing } = data;
            const room = rooms[roomId];
            if (!room) return;
            room.music = { url, name, playing };
            io.to(roomId).emit("music-update", room.music);
        } catch (err) {
            console.error("music-update error:", err);
        }
    });

    socket.on("lock-seat", (data) => {
        try {
            const { roomId, seatNumber, locked } = data;
            const room = rooms[roomId];
            if (!room || !isOwnerOrAdmin(room, socket.userId)) return;
            room.lockedSeats = room.lockedSeats || [];
            if (locked) {
                if (!room.lockedSeats.includes(seatNumber)) room.lockedSeats.push(seatNumber);
            } else {
                room.lockedSeats = room.lockedSeats.filter((n) => n !== seatNumber);
            }
            io.to(roomId).emit("seat-lock-update", { seatNumber, locked: !!locked });
        } catch (err) {
            console.error("lock-seat error:", err);
        }
    });

    socket.on("kick-user", (data) => {
        try {
            const { roomId, targetUserId } = data;
            const room = rooms[roomId];
            if (!room || !isOwnerOrAdmin(room, socket.userId)) return;
            if (targetUserId === room.hostId) return;
            room.seats.forEach((seat, i) => {
                if (seat && seat.userId === targetUserId) {
                    room.seats[i] = null;
                    io.to(roomId).emit("seat-update", { seatNumber: i + 1, action: "leave" });
                }
            });
            room.onlineUsers = room.onlineUsers.filter((u) => u.userId !== targetUserId);
            const targetSid = socketsByUserId[targetUserId];
            if (targetSid) {
                io.to(targetSid).emit("kicked", { roomId, message: "তোমাকে এই রুম থেকে বের করে দেওয়া হয়েছে" });
                const ts = io.sockets.sockets.get(targetSid);
                if (ts) ts.leave(roomId);
            }
            io.to(roomId).emit("user-count", { count: room.onlineUsers.length });
            broadcastRoomList();
            console.log(`👢 ${targetUserId} kicked from "${room.roomName}" by ${socket.userId}`);
        } catch (err) {
            console.error("kick-user error:", err);
        }
    });

    socket.on("set-admin", (data) => {
        try {
            const { roomId, targetUserId, isAdmin } = data;
            const room = rooms[roomId];
            if (!room || room.hostId !== socket.userId) return;
            room.adminIds = room.adminIds || [];
            if (isAdmin) {
                if (!room.adminIds.includes(targetUserId)) room.adminIds.push(targetUserId);
            } else {
                room.adminIds = room.adminIds.filter((id) => id !== targetUserId);
            }
            room.onlineUsers.forEach((u) => { if (u.userId === targetUserId) u.role = roleForUser(room, targetUserId); });
            room.seats.forEach((s) => { if (s && s.userId === targetUserId) s.role = roleForUser(room, targetUserId); });
            saveRoomsToDisk();
            io.to(roomId).emit("room-state", room);
        } catch (err) {
            console.error("set-admin error:", err);
        }
    });

    socket.on("update-room-background", (data) => {
        try {
            const { roomId, url } = data;
            const room = rooms[roomId];
            if (!room || !isOwnerOrAdmin(room, socket.userId)) return;
            room.background = url;
            saveRoomsToDisk();
            io.to(roomId).emit("room-background-update", { url });
        } catch (err) {
            console.error("update-room-background error:", err);
        }
    });

    socket.on("close-room", (data) => {
        try {
            const { roomId } = data;
            const room = rooms[roomId];
            if (!room || room.hostId !== socket.userId) return;
            io.to(roomId).emit("room-error", { message: "মালিক এই রুমটি বন্ধ করে দিয়েছে" });
            io.socketsLeave(roomId);
            delete rooms[roomId];
            saveRoomsToDisk();
            broadcastRoomList();
        } catch (err) {
            console.error("close-room error:", err);
        }
    });

    socket.on("clear-chat", (data) => {
        try {
            const { roomId } = data;
            const room = rooms[roomId];
            if (!room || !isOwnerOrAdmin(room, socket.userId)) return;
            room.messages = [];
            io.to(roomId).emit("chat-cleared", { by: socket.userName || socket.userId });
            console.log(`🧹 Chat cleared in "${room.roomName}" by ${socket.userId}`);
        } catch (err) {
            console.error("clear-chat error:", err);
        }
    });

    socket.on("game-dice-play", (data) => {
        try {
            const { roomId, stake, guess } = data;
            const user = Object.values(users).find((u) => u.userId === socket.userId);
            if (!user) return;
            const bet = Math.max(1, Math.min(500, Math.floor(Number(stake) || 0)));
            const pick = Math.max(1, Math.min(6, Math.floor(Number(guess) || 0)));
            if (user.coins < bet) {
                socket.emit("room-error", { message: "পর্যাপ্ত কয়েন নেই" });
                return;
            }
            const roll = crypto.randomInt(1, 7);
            const won = roll === pick;
            user.coins += won ? bet * 5 : -bet;
            user.coins = Math.max(0, user.coins);
            user.level = levelFromCoins(user.coins);
            saveUsers();
            logTransaction(user.userId, "coins", won ? bet * 5 : -bet, "Dice game");
            socket.emit("game-dice-result", { roll, pick, won, bet, coins: user.coins });
            if (roomId && rooms[roomId]) {
                io.to(roomId).emit("new-message", {
                    userId: user.userId, userName: user.name,
                    message: won ? `🎲 ডাইস খেলায় জিতলো! (${roll})` : `🎲 ডাইস খেলল, জিততে পারলো না (${roll})`,
                    time: new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
                    system: true
                });
            }
        } catch (err) {
            console.error("game-dice-play error:", err);
        }
    });

    socket.on("voice-offer", (data) => {
        socket.to(data.target).emit("voice-offer", { offer: data.offer, from: socket.id, userId: socket.userId });
    });
    socket.on("voice-answer", (data) => {
        socket.to(data.target).emit("voice-answer", { answer: data.answer, from: socket.id });
    });
    socket.on("voice-candidate", (data) => {
        socket.to(data.target).emit("voice-candidate", { candidate: data.candidate, from: socket.id });
    });

    socket.on("disconnect", () => {
        try {
            if (socket.userId && socketsByUserId[socket.userId] === socket.id) {
                delete socketsByUserId[socket.userId];
            }
            if (socket.currentRoom && socket.userId) {
                const roomId = socket.currentRoom;
                const userId = socket.userId;
                const timer = setTimeout(() => {
                    const room = rooms[roomId];
                    if (room) {
                        room.seats.forEach((seat, i) => {
                            if (seat && seat.userId === userId) {
                                room.seats[i] = null;
                                io.to(roomId).emit("seat-update", { seatNumber: i + 1, action: "leave" });
                            }
                        });
                        room.onlineUsers = room.onlineUsers.filter((u) => u.userId !== userId);
                        io.to(roomId).emit("user-count", { count: room.onlineUsers.length });
                        broadcastRoomList();
                    }
                    delete pendingDisconnects[userId];
                }, 12000);
                pendingDisconnects[userId] = { timer, roomId };
            }
        } catch (err) {
            console.error("disconnect handler error:", err);
        }
    });
});

// ---------- Global error safety nets ----------
process.on("uncaughtException", (err) => {
    console.error("❌ Uncaught Exception:", err);
});
process.on("unhandledRejection", (err) => {
    console.error("❌ Unhandled Rejection:", err);
});

http.listen(8080, () => {
    console.log(`🚀 ${APP_NAME} Server: http://localhost:8080`);
    console.log("📱 OTP Termux এ দেখাবে");
});
