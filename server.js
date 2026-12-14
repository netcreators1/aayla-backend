require('dotenv').config();
const express = require('express');
const { WebSocketServer } = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { processIntent, getGuestName, db } = require('./pmsHandler');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const RADIO_STATIONS = [
  {
    keywords: ['bhakti', 'bhajan', 'mantra', 'devotional', 'spiritual', 'shiva', 'hanuman', 'aarti'],
    name: 'Bhakti World Radio',
    url: 'http://hot.out.airtime.pro:8000/hot_a'
  },
  {
    keywords: ['instrumental', 'classical', 'sitar', 'flute', 'relax', 'meditation', 'calm'],
    name: 'Radio 2B India',
    url: 'http://radio2bindia.out.airtime.pro:8000/radio2bindia_a'
  },
  {
    keywords: ['retro', 'classic', 'old', '90s', '80s', '70s', 'evergreen', 'radio'],
    name: '4Lobos Bollywood Radio',
    url: 'http://puma.streemlion.com:4130/stream'
  }
];

const DEFAULT_RADIO_STATION = {
  name: 'FnF.FM Bollywood Hits',
  url: 'http://192.99.8.192:5032/;stream'
};

function pickRadioStation(songQuery = '') {
  const q = String(songQuery).toLowerCase();
  return RADIO_STATIONS.find(st => st.keywords.some(k => q.includes(k))) || DEFAULT_RADIO_STATION;
}

function createWavHeader(dataLength) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(16000 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataLength, 40);
  return header;
}

wss.on('connection', (ws) => {
  console.log('ESP32 Voice Bot connected!');
  let audioBuffer = [];
  let roomId = "UNKNOWN";

  ws.on('message', async (message, isBinary) => {
    if (!isBinary) {
      try {
        const data = JSON.parse(message.toString());
        if (data.type === 'start') {
          console.log(`Started recording for Room: ${data.roomId}`);
          roomId = data.roomId;
          ws.roomId = roomId; // Attach to ws so the alarm cron can find it!
          audioBuffer = []; // clear buffer
        } else if (data.type === 'stop') {
          console.log('Stopped recording, processing audio...');
          await processAudio(Buffer.concat(audioBuffer), ws, roomId);
        }
      } catch (e) {
        console.error("Invalid JSON:", message.toString());
      }
    } else {
      audioBuffer.push(message);
    }
  });
  ws.on('close', () => {
    if (ws.sleepTimer) clearTimeout(ws.sleepTimer);
    console.log('ESP32 disconnected.');
  });
});

async function processAudio(pcmBuffer, ws, roomId) {
  try {
    ws.send(JSON.stringify({ type: "trace", message: `Received ${pcmBuffer.length} bytes of audio.` }));
    const wavHeader = createWavHeader(pcmBuffer.length);
    const wavBuffer = Buffer.concat([wavHeader, pcmBuffer]);
    
    ws.send(JSON.stringify({ type: "trace", message: "Calling Groq Whisper..." }));
    const formData = new FormData();
    formData.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'audio.wav');
    formData.append('model', 'whisper-large-v3');
    formData.append('temperature', '0.0');
    formData.append('prompt', 'A hotel guest at Shagun Resort speaking English, Hindi, or Hinglish.');

    const whisperResponse = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.GROQ_API_KEY}` },
      body: formData
    });

    const whisperData = await whisperResponse.json();
    if (whisperData.error) throw new Error("Groq STT Failed");
    const userText = whisperData.text.trim();
    ws.send(JSON.stringify({ type: 'trace', message: `Heard: "${userText}"` }));

    const guestName = await getGuestName(roomId);
    
    const prompt = `You are Aayla, the warm and helpful luxury hotel room AI at Shagun Resort. Guest: ${guestName}, Room: ${roomId}.
    Guests may speak in English, Hindi, or Hinglish. Understand Hindi/Hinglish requests accurately, and write any spoken text in clear English or Romanized Hinglish (Latin script) so text-to-speech pronounces it naturally.
    Map the guest request to one of the following actions. Do not disclose hotel revenue or management financials.
    Respond ONLY with a JSON object matching this schema:
    {
      "action": "order_food" | "housekeeping" | "laundry" | "iot_control" | "book_cab" | "resort_service" | "play_music" | "sleep_timer" | "get_news" | "get_weather" | "toggle_dnd" | "alarm_set" | "general_query",
      "items": ["coffee", "sandwich"], // list of items if order_food
      "upsell": "Would you also like to add a fresh lime soda or gulab jamun with that?", // optional short 1-sentence add-on suggestion if order_food
      "task": "clean room", // if housekeeping, laundry, or resort_service (e.g. "Spa appointment", "Late check-out until 3 PM", "Anniversary cake", "Sightseeing tour")
      "device": "AC", // if iot_control
      "state": "on", // if iot_control
      "destination": "airport", // if book_cab
      "city": "New Delhi", // optional city name if get_weather
      "enabled": true, // true or false if toggle_dnd
      "minutes": 20, // number of minutes if sleep_timer
      "time": "7:00 AM", // if alarm_set
      "song": "bollywood", // if play_music (e.g. "bollywood", "retro", "instrumental", "bhakti", "radio")
      "response": "Answer to general query" // if general_query (mention Shagun Resort's room dining, spa, sightseeing cabs, express laundry, or celebration setups when relevant)
    }
    Guest request: "${userText}"`;

    const llmResponse = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
        messages: [{ role: "user", content: prompt }],
        response_format: { type: "json_object" }
      })
    });
    
    const intentJSON = (await llmResponse.json()).choices[0].message.content;
    ws.send(JSON.stringify({ type: "trace", message: `LLM Output: ${intentJSON}` }));
    
    const responseText = await processIntent(intentJSON, roomId, guestName);
    ws.send(JSON.stringify({ type: "trace", message: `Response: ${responseText}` }));

    ws.send(JSON.stringify({ type: "trace", message: "Calling Deepgram TTS (linear16)..." }));
    const ttsResponse = await fetch('https://api.deepgram.com/v1/speak?model=aura-asteria-en&encoding=linear16&sample_rate=16000&container=none', {
      method: 'POST',
      headers: {
        'Authorization': `Token ${process.env.DEEPGRAM_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ text: responseText })
    });

    const rawPcm = Buffer.from(await ttsResponse.arrayBuffer()); // No WAV header to slice!

    ws.send(JSON.stringify({ type: 'audio_start', size: rawPcm.length }));
    
    // Send in small, safely-paced chunks to prevent ESP32 packet truncation.
    // Truncation causes byte-misalignment, which swaps the Endianness and creates pure hissing/white noise!
    const chunkSize = 512; // 512 bytes = 16ms of audio
    
    for (let i = 0; i < rawPcm.length; i += chunkSize) {
      ws.send(rawPcm.slice(i, i + chunkSize));
      // Pace the delivery slightly faster than real-time (16ms of audio -> 10ms wait)
      // This prevents starvation while preventing buffer overflows
      await new Promise(r => setTimeout(r, 10));
    }
    
    ws.send(JSON.stringify({ type: 'audio_end' }));

    // Parse intent for post-TTS device actions (music, DND, sleep timer)
    let parsedIntent = {};
    try { parsedIntent = JSON.parse(intentJSON); } catch (e) {}

    // If the intent was music, trigger the ESP8266Audio MP3 stream!
    if (parsedIntent.action === 'play_music') {
      const station = pickRadioStation(parsedIntent.song || userText);
      ws.send(JSON.stringify({ type: 'trace', message: `Selected Radio: ${station.name} (${station.url})` }));
      setTimeout(() => {
        ws.send(JSON.stringify({ 
          type: 'music', 
          url: station.url
        }));
      }, 800); // Wait for TTS to finish speaking before handing over I2S driver
    } else if (parsedIntent.action === 'toggle_dnd') {
      const enabled = parsedIntent.enabled !== false;
      setTimeout(() => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'dnd', enabled }));
      }, 800);
    } else if (parsedIntent.action === 'sleep_timer') {
      const mins = Math.max(1, Math.min(180, parseInt(parsedIntent.minutes, 10) || 20));
      if (ws.sleepTimer) clearTimeout(ws.sleepTimer);
      ws.sleepTimer = setTimeout(() => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'stop_music' }));
      }, mins * 60 * 1000);
    }

  } catch (error) {
    console.error(error);
    ws.send(JSON.stringify({ type: "trace", message: `Error: ${error.message}` }));
  }
}

// --- ALARM CRON JOB ---
setInterval(async () => {
  try {
    const alarmsSnapshot = await db.ref('alarms').orderByChild('status').equalTo('Active').once('value');
    if (alarmsSnapshot.exists()) {
      const now = new Date();
      alarmsSnapshot.forEach((childSnapshot) => {
        const alarm = childSnapshot.val();
        if (alarm.targetTime) {
          const target = new Date(alarm.targetTime);
          if (now >= target) {
            console.log(`Triggering alarm for room ${alarm.roomNumber}!`);
            
            // Find the connected websocket for this room
            wss.clients.forEach((client) => {
              // WebSocket.OPEN is 1
              if (client.readyState === 1 && client.roomId === alarm.roomNumber) {
                client.send(JSON.stringify({ type: 'alarm_trigger' }));
              }
            });
            
            // Mark as triggered so we don't trigger it again
            childSnapshot.ref.update({ status: 'Triggered' });
          }
        }
      });
    }
  } catch (err) {
    console.error("Alarm Cron Error:", err);
  }
}, 5000); // Check every 5 seconds

server.listen(process.env.PORT || 3000, () => console.log('Backend running'));
