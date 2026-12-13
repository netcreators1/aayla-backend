const admin = require('firebase-admin');
const chrono = require('chrono-node');
const Papa = require('papaparse');

// We use the same service account as the Aiosell integration
let serviceAccount;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    serviceAccount = require('../pmshotel-a0426-firebase-adminsdk-fbsvc-082978dc82.json');
  }
} catch (e) {
  console.warn("Could not load Firebase Service Account. PMS Integration will fail if not deployed with FIREBASE_SERVICE_ACCOUNT env var.");
}

if (serviceAccount && !admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: "https://my-shagun-pms-100-default-rtdb.firebaseio.com"
  });
}

const db = admin.apps.length ? admin.database() : null;

const PUBLIC_MENU_URL = "https://docs.google.com/spreadsheets/d/1t1fewWf5izb958lm16CCwrZYkYi3lM_bh2auilnuz_M/export?format=csv&gid=0";
const PUBLIC_LIQUOR_URL = "https://docs.google.com/spreadsheets/d/1t1fewWf5izb958lm16CCwrZYkYi3lM_bh2auilnuz_M/export?format=csv&gid=419553995";

let menuCache = null;
let lastFetch = 0;

const NEWS_RSS_FEEDS = [
  "https://timesofindia.indiatimes.com/rssfeedstopstories.cms",
  "https://feeds.bbci.co.uk/news/world/asia/india/rss.xml"
];

function decodeXmlEntities(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

async function fetchTopHeadlines(limit = 4) {
  for (const url of NEWS_RSS_FEEDS) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (!res.ok) continue;

      const xml = await res.text();
      const titles = [...xml.matchAll(/<item>[\s\S]*?<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/g)]
        .map(m => decodeXmlEntities(m[1]))
        .filter(Boolean)
        .slice(0, limit);

      if (titles.length) return titles;
    } catch (e) {
      console.warn(`News RSS fetch failed for ${url}:`, e.message);
    }
  }
  return [];
}

async function fetchMenuPrices() {
  const now = Date.now();
  if (menuCache && now - lastFetch < 1000 * 60 * 60) {
    return menuCache; // cache for 1 hour
  }
  
  const prices = {};
  
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000); // 3 second timeout
    
    const foodRes = await fetch(PUBLIC_MENU_URL, { signal: controller.signal });
    const foodCsv = await foodRes.text();
    Papa.parse(foodCsv, {
      header: true,
      complete: (results) => {
        results.data.forEach(item => {
          const name = item['Item Name'] || item.ItemName;
          if (name && item.Price) {
            prices[name.trim().toLowerCase()] = Number(item.Price);
          }
        });
      }
    });

    const liquorRes = await fetch(PUBLIC_LIQUOR_URL, { signal: controller.signal });
    const liquorCsv = await liquorRes.text();
    Papa.parse(liquorCsv, {
      header: true,
      complete: (results) => {
        results.data.forEach(item => {
          const name = item['Item Name'] || item.ItemName;
          if (name && item.Price) {
            prices[name.trim().toLowerCase()] = Number(item.Price);
          }
        });
      }
    });
    
    clearTimeout(timeoutId);
    
    menuCache = prices;
    lastFetch = now;
  } catch (error) {
    console.error("Error fetching menu for pricing (likely timeout)", error.message);
    // If it fails, we just return the empty prices object (or the stale cache if we had one)
    if (menuCache) return menuCache;
  }
  
  return prices;
}

async function getGuestName(roomId) {
  if (!db || !roomId || roomId === "UNKNOWN") return "Guest";
  try {
    const resSnap = await db.ref("reservations").once("value");
    const resData = resSnap.val();
    if (resData) {
      // Find the reservation matching the roomId
      const reservations = Object.values(resData);
      // We assume the most recent reservation for this room is the active one
      // or we can look for specific statuses like "checked_in" if they exist.
      const activeRes = reservations.reverse().find(r => String(r.room) === String(roomId));
      
      if (activeRes && activeRes.guestName) {
        return activeRes.guestName;
      }
    }
  } catch (e) {
    console.error("Failed to fetch guest name from Firebase:", e);
  }
  return "Guest";
}

async function processIntent(intentText, roomId, guestName = "VoiceBot Guest") {
  if (!db) {
    console.error("Firebase not initialized. Cannot process intent.");
    return "I'm sorry, I am not connected to the hotel system right now.";
  }

  try {
    const intent = JSON.parse(intentText);
    
    if (intent.action === "order_food") {
      // Send Food & Liquor orders to the exact foodOrders path in the PMS
      const orderRef = db.ref(`foodOrders`).push();
      
      const menuPrices = await fetchMenuPrices();
      
      // The PMS expects `items` to be an object with qty, price, and type
      const formattedItems = {};
      let subTotal = 0;
      
      intent.items.forEach(item => {
        const capitalized = item.charAt(0).toUpperCase() + item.slice(1);
        const searchName = item.toLowerCase();
        
        // Find price from CSV (fallback to 0 if not found in menu)
        const itemPrice = menuPrices[searchName] || 0;
        
        formattedItems[capitalized] = {
          qty: 1,
          price: itemPrice,
          type: "food" // Assuming voice orders default to food tax bracket for simplicity, or we could look up type.
        };
        
        subTotal += itemPrice;
      });
      
      const cgst = subTotal * 0.025; 
      const sgst = subTotal * 0.025;
      const flatTax = 0; // We assume food for voice orders.
      const totalAmount = subTotal + cgst + sgst + flatTax;

      const payload = {
        room: roomId || "UNKNOWN",
        guestName: guestName,
        orderClass: "Room",
        orderType: "food",
        items: formattedItems,
        subTotal: subTotal,
        cgst: cgst,
        sgst: sgst,
        flatTax: flatTax,
        totalAmount: totalAmount,
        status: "new", // "new" triggers the PMS sound notification!
        timestamp: admin.database.ServerValue.TIMESTAMP,
        source: "VoiceBot Aayla"
      };

      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("Firebase connection timed out. Check Database URL.")), 5000));
      await Promise.race([orderRef.set(payload), timeout]);

      const details = intent.items.join(" and ");
      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `Thank you, ${guestName}. ` : "";
      const upsellText = intent.upsell ? ` ${intent.upsell}` : "";
      return `${greeting}Your order for ${details} has been accepted and is currently being processed. It will be delivered to your room in approximately 15 minutes.${upsellText}`;
    } 
    else if (intent.action === "laundry") {
      const requestRef = db.ref("laundry").push();
      
      const formattedItems = {};
      const displayTask = intent.task.charAt(0).toUpperCase() + intent.task.slice(1);
      
      formattedItems[displayTask] = {
        qty: 1,
        price: 0
      };

      const payload = {
        room: roomId || "UNKNOWN",
        guestName: guestName,
        items: formattedItems,
        totalPieces: 1,
        totalAmount: 0,
        notes: "Requested via Voice Assistant",
        priority: "Normal",
        status: "pending", // lowercase p for Laundry
        timestamp: new Date().toISOString(),
        source: "VoiceBot Aayla"
      };

      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("Firebase connection timed out.")), 5000));
      await Promise.race([requestRef.set(payload), timeout]);

      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `Certainly, ${guestName}. ` : "";
      return `${greeting}I have notified the laundry team to ${intent.task}. They will be with you shortly.`;
    }
    
    else if (intent.action === "housekeeping") {
      const requestRef = db.ref("roomRequests").push(); // React dashboard listens to 'roomRequests'
      
      const displayTask = intent.task.charAt(0).toUpperCase() + intent.task.slice(1);
      
      const payload = {
        roomNumber: roomId || "UNKNOWN",
        guestName: guestName,
        requestType: displayTask,
        notes: "Requested via Voice Assistant",
        status: "Pending", // uppercase P for RoomRequests
        timestamp: new Date().toISOString()
      };

      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("Firebase connection timed out.")), 5000));
      await Promise.race([requestRef.set(payload), timeout]);

      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `Certainly, ${guestName}. ` : "";
      return `${greeting}I have notified the housekeeping staff to ${intent.task}. They will be with you shortly.`;
    }

    else if (intent.action === "resort_service") {
      const requestRef = db.ref("roomRequests").push();
      const taskText = intent.task || "concierge service";
      const displayTask = taskText.charAt(0).toUpperCase() + taskText.slice(1);

      const payload = {
        roomNumber: roomId || "UNKNOWN",
        guestName: guestName,
        requestType: `Concierge: ${displayTask}`,
        notes: "Paid service / concierge request via Voice Assistant",
        status: "Pending",
        timestamp: new Date().toISOString()
      };

      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("Firebase connection timed out.")), 5000));
      await Promise.race([requestRef.set(payload), timeout]);

      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `Certainly, ${guestName}. ` : "";
      return `${greeting}I have sent your request for ${taskText} to our Shagun Resort concierge team. They will confirm the details with you shortly.`;
    }
    
    else if (intent.action === "get_revenue") {
      // Disabled for in-room Ayla devices (management-only data)
      return "I'm sorry, hotel revenue information is only available to management.";
    }
    
    else if (intent.action === "iot_control") {
      const dev = (intent.device || "").toLowerCase();
      const st = (intent.state || "on").toLowerCase();
      
      if (dev.includes("ac") || dev.includes("air")) {
          // Legacy support: push to iot_commands for AC
          await db.ref("iot_commands").push({
             room: roomId || "UNKNOWN",
             type: "AC",
             action: st,
             timestamp: new Date().toISOString()
          });
      } else {
          // New architecture: sync to iot_state
          const safeDevice = dev.replace(/[^a-zA-Z0-9_]/g, '_');
          await db.ref(`iot_state/${roomId || "UNKNOWN"}/${safeDevice}`).set(st);
      }
      
      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `Okay, ${guestName}, ` : "Okay, ";
      return `${greeting}I have turned ${st} the ${dev.replace('_', ' ')}.`;
    }

    else if (intent.action === "book_cab") {
      const requestRef = db.ref("roomRequests").push(); // Pushes directly to the dashboard's Room Requests section!
      
      const destination = intent.destination || "your requested destination";
      
      const payload = {
        roomNumber: roomId || "UNKNOWN",
        guestName: guestName,
        requestType: "Cab Booking",
        notes: `Destination: ${destination} (Requested via Voice AI)`,
        status: "Pending",
        timestamp: new Date().toISOString(),
        source: "VoiceBot Aayla"
      };

      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("Firebase connection timed out.")), 5000));
      await Promise.race([requestRef.set(payload), timeout]);

      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `Certainly, ${guestName}. ` : "";
      return `${greeting}I have booked a cab to ${destination}. You will be notified when it arrives.`;
    }

    else if (intent.action === "alarm_set") {
      const requestRef = db.ref("alarms").push();
      const alarmTime = intent.time || "your requested time";
      
      // Force chrono-node to evaluate in Indian Standard Time (IST)
      let timeStr = alarmTime.toLowerCase().includes('ist') ? alarmTime : alarmTime + " IST";
      let parsedDate = chrono.parseDate(timeStr);
      let targetIso = parsedDate ? parsedDate.toISOString() : null;

      const payload = {
        roomNumber: roomId || "UNKNOWN",
        guestName: guestName,
        timeString: alarmTime,
        targetTime: targetIso,
        status: "Active",
        timestamp: new Date().toISOString()
      };
      
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("Firebase connection timed out.")), 5000));
      await Promise.race([requestRef.set(payload), timeout]);

      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `Okay, ${guestName}. ` : "Okay. ";
      
      if (targetIso) {
          return `${greeting}I have set your alarm for ${alarmTime}.`;
      } else {
          return `${greeting}I have saved your alarm for ${alarmTime}, but I wasn't entirely sure of the exact time.`;
      }
    }

    else if (intent.action === "play_music") {
      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `Okay, ${guestName}. ` : "Okay. ";
      return `${greeting}Playing ${intent.song || "music"} on your smart speaker.`;
    }

    else if (intent.action === "get_news") {
      const headlines = await fetchTopHeadlines(4);
      if (!headlines.length) {
        return "I'm sorry, I couldn't fetch today's news headlines right now. Please try again in a moment.";
      }
      const greeting = guestName !== "Guest" && guestName !== "VoiceBot Guest" ? `${guestName}, here` : "Here";
      const ordinals = ["First", "Second", "Third", "Fourth"];
      const bulletin = headlines.map((h, i) => `${ordinals[i] || "Next"}: ${h}.`).join(" ");
      return `${greeting} are today's top news headlines. ${bulletin}`;
    }

    else if (intent.action === "general_query") {
      return intent.response;
    }
    
    return "I'm sorry, I didn't quite catch that. Could you repeat?";
    
  } catch (error) {
    console.error("Error processing intent:", error);
    return "I'm sorry, I encountered an error while processing your request.";
  }
}

module.exports = { processIntent, getGuestName, db };
