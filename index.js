require("dotenv").config();
const express = require("express");
const axios = require("axios");
const http = require("http");
const WebSocket = require("ws");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: "/media-stream" });

app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// ─── 16000hz → 8000hz downsample ─────────────────────────────────────────────
// function downsample16kTo8k(buffer) {
//   const result = Buffer.alloc(buffer.length / 2);
//   for (let i = 0; i < result.length / 2; i++) {
//     const sample = buffer.readInt16LE(i * 4);
//     result.writeInt16LE(sample, i * 2);
//   }
//   return result;
// }

function downsample16kTo8k(buffer) {
  // Ensure even number of samples
  const samples = Math.floor(buffer.length / 4);
  const result = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const sample = buffer.readInt16LE(i * 4);
    result.writeInt16LE(sample, i * 2);
  }
  return result;
}

// ─── PCM 16bit → MuLaw conversion ────────────────────────────────────────────
function pcmToMulaw(buffer) {
  const BIAS = 0x84;
  const CLIP = 32635;
  const encodeTable = [
    0, 0, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 4,
    4, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5,
    5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
    6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
    6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
    6, 6, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
    7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
    7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
    7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
    7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
    7, 7, 7, 7, 7, 7,
  ];

  const result = Buffer.alloc(buffer.length / 2);
  for (let i = 0; i < result.length; i++) {
    let sample = buffer.readInt16LE(i * 2);
    let sign = (sample >> 8) & 0x80;
    if (sign !== 0) sample = -sample;
    if (sample > CLIP) sample = CLIP;
    sample += BIAS;
    let exponent = encodeTable[(sample >> 7) & 0xff];
    let mantissa = (sample >> (exponent + 3)) & 0x0f;
    result[i] = ~(sign | (exponent << 4) | mantissa);
  }
  return result;
}

// ─── Incoming call ────────────────────────────────────────────────────────────
app.post("/incoming-call", async (req, res) => {
  const calledNumber = req.body.To;
  const callerNumber = req.body.From;
  console.log(`📞 Call aaya: ${callerNumber} → ${calledNumber}`);

  try {
    const response = await axios.get(
      `${process.env.LARAVEL_API_URL}/internal/client-by-number`,
      {
        params: { twilio_number: calledNumber },
        paramsSerializer: (params) =>
          Object.keys(params)
            .map((k) => `${k}=${encodeURIComponent(params[k])}`)
            .join("&"),
      },
    );

    const client = response.data.client;
    console.log(
      `✅ Client mila: ${client.company_name} | Agent: ${client.elevenlabs_agent_id}`,
    );

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="wss://${req.headers.host}/media-stream">
      <Parameter name="agent_id" value="${client.elevenlabs_agent_id}"/>
      <Parameter name="caller_number" value="${callerNumber}"/>
      <Parameter name="client_id" value="${client.id}"/>
    </Stream>
  </Connect>
</Response>`;

    res.type("text/xml").send(twiml);
  } catch (err) {
    console.error("❌ Error:", err.message);
    res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Sorry, this service is not available right now. Please try again later.</Say>
</Response>`);
  }
});

// ─── WebSocket bridge ─────────────────────────────────────────────────────────
wss.on("connection", (twilioWs) => {
  console.log("🔌 Twilio WebSocket connected");

  let elevenLabsWs = null;
  let streamSid = null;
  const keepAlive = setInterval(() => {
    if (twilioWs.readyState === WebSocket.OPEN) {
      twilioWs.ping();
    }
  }, 10000);
  twilioWs.on("message", async (message) => {
    const data = JSON.parse(message);

    // ── Call start ────────────────────────────────────────────────────────────
    if (data.event === "start") {
      streamSid = data.start.streamSid;
      const agentId = data.start.customParameters.agent_id;
      const callerNum = data.start.customParameters.caller_number;
      console.log(`🤖 Agent: ${agentId} | Stream: ${streamSid}`);

      const signedUrl = await getSignedUrl(agentId);
      // Phir connect karo
      elevenLabsWs = new WebSocket(signedUrl);

      //   elevenLabsWs = new WebSocket(
      //     `wss://api.elevenlabs.io/v1/convai/conversation?agent_id=${agentId}`,
      //     { headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY } },
      //   );

      elevenLabsWs.on("open", () => {
        console.log("✅ ElevenLabs connected");
        elevenLabsWs.send(
          JSON.stringify({
            type: "conversation_initiation_client_data",
            conversation_config_override: {
              tts: { optimize_streaming_latency: 3 },
              conversation: {
                audio: {
                  // ← input block bilkul hata do
                  output: {
                    encoding: "pcm_16000",
                    sample_rate: 16000,
                    chunk_length_schedule: [200],
                  },
                },
              },
            },
            dynamic_variables: {
              customer_name: "Caller",
              caller_phone: callerNum,
              account_status: "new",
              last_order_id: "N/A",
              open_tickets: "none",
            },
          }),
        );
      });

      elevenLabsWs.on("message", (aiMessage) => {
        const aiData = JSON.parse(aiMessage);

        // Ping → Pong
        if (aiData.type === "ping") {
          setTimeout(() => {
            if (elevenLabsWs.readyState === WebSocket.OPEN) {
              elevenLabsWs.send(
                JSON.stringify({
                  type: "pong",
                  event_id: aiData.ping_event.event_id,
                }),
              );
            }
          }, aiData.ping_event.ping_ms ?? 0);
          return;
        }

        // Audio → downsample 16k→8k → mulaw → Twilio
        if (aiData.type === "audio") {
          const audioBase64 = aiData.audio_event?.audio_base_64;
          if (audioBase64 && twilioWs.readyState === WebSocket.OPEN) {
            const pcm16k = Buffer.from(audioBase64, "base64");
            const pcm8k = downsample16kTo8k(pcm16k);
            const mulaw = pcmToMulaw(pcm8k);
            twilioWs.send(
              JSON.stringify({
                event: "media",
                streamSid,
                media: { payload: mulaw.toString("base64") },
              }),
            );
          }
          return;
        }

        // Interruption
        if (aiData.type === "interruption" && streamSid) {
          twilioWs.send(JSON.stringify({ event: "clear", streamSid }));
          return;
        }

        // Logs
        if (aiData.type === "user_transcript") {
          console.log(
            `👤 Caller: ${aiData.user_transcription_event.user_transcript}`,
          );
        }
        if (aiData.type === "agent_response") {
          console.log(
            `🤖 Agent: ${aiData.agent_response_event.agent_response}`,
          );
        }
      });

      elevenLabsWs.on("error", (err) =>
        console.error("❌ ElevenLabs error:", err.message),
      );
      elevenLabsWs.on("close", (code, reason) =>
        console.log(`ElevenLabs closed: ${code} ${reason}`),
      );
    }
    if (data.event === "media" && elevenLabsWs?.readyState === WebSocket.OPEN) {
      const mulaw = Buffer.from(data.media.payload, "base64");
      const pcm8k = mulawToPcm(mulaw);
      const pcm16k = upsample8kTo16k(pcm8k);
      elevenLabsWs.send(
        JSON.stringify({
          user_audio_chunk: pcm16k.toString("base64"),
        }),
      );
    }
    // ── Caller audio → ElevenLabs ─────────────────────────────────────────────
    // if (data.event === "media" && elevenLabsWs?.readyState === WebSocket.OPEN) {
    //   console.log("🎤 Caller audio chunk size:", data.media.payload.length);
    //   elevenLabsWs.send(
    //     JSON.stringify({ user_audio_chunk: data.media.payload }),
    //   );
    // }

    // ── Call end ──────────────────────────────────────────────────────────────
    if (data.event === "stop") {
      console.log("📵 Call ended");
      elevenLabsWs?.close();
    }
  });

  twilioWs.on("close", () => {
    clearInterval(keepAlive);
    console.log("Twilio WS closed");
    elevenLabsWs?.close();
  });
});
async function getSignedUrl(agentId) {
  const response = await axios.get(
    `https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${agentId}`,
    { headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY } },
  );
  return response.data.signed_url;
}

function mulawToPcm(mulawBuffer) {
  const result = Buffer.alloc(mulawBuffer.length * 2);
  for (let i = 0; i < mulawBuffer.length; i++) {
    let mulaw = ~mulawBuffer[i];
    const sign = mulaw & 0x80;
    const exponent = (mulaw >> 4) & 0x07;
    const mantissa = mulaw & 0x0f;
    let sample = ((mantissa << 1) + 33) << (exponent + 2);
    sample = sign ? 33 - sample : sample - 33;
    result.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i * 2);
  }
  return result;
}

// PCM 8khz → PCM 16khz upsample
function upsample8kTo16k(buf) {
  const result = Buffer.alloc(buf.length * 2);
  for (let i = 0; i < buf.length / 2; i++) {
    const s = buf.readInt16LE(i * 2);
    result.writeInt16LE(s, i * 4);
    result.writeInt16LE(s, i * 4 + 2);
  }
  return result;
}
// ─── Health check ─────────────────────────────────────────────────────────────
app.get("/", (req, res) => res.json({ status: "✅ Voice server running" }));

server.listen(process.env.PORT || 3000, () => {
  server.keepAliveTimeout = 60000;
  server.headersTimeout = 65000;
  console.log(`🚀 Server running on port ${process.env.PORT || 3000}`);
});
