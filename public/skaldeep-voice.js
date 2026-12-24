/* CodesSkal · SkalDeep voice runtime (shared by the studio page and the desktop overlay).
 * - ContinuousVoice: hands-free VAD microphone with local Whisper transcription segments.
 * - SkalDeepSpeech: reliable offline narration (server system TTS first, Web Speech fallback).
 * No build step: exposed as window.SkalDeepVoice / window.SkalDeepSpeech. */
(function (global) {
  'use strict';

  function pickMime() {
    if (typeof MediaRecorder === 'undefined') return '';
    var candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    for (var i = 0; i < candidates.length; i++) {
      try { if (MediaRecorder.isTypeSupported(candidates[i])) return candidates[i]; } catch (e) { /* ignore */ }
    }
    return '';
  }

  function errorText(error) {
    if (!error) return 'ошибка микрофона';
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return 'доступ к микрофону запрещён';
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') return 'микрофон не найден';
    if (error.name === 'NotReadableError') return 'микрофон занят другим приложением';
    return String(error.message || error);
  }

  class ContinuousVoice {
    constructor(options) {
      this.opts = Object.assign({
        lang: 'ru-RU',
        sttUrl: '/api/stt/transcribe',
        silenceMs: 850,
        maxSegmentMs: 12000,
        minSegmentMs: 380,
        threshold: 0.02,
        sttTimeoutMs: 35000,
        maxQueue: 2,
        bargeIn: true,
        bargeThreshold: 0.085,
      }, options || {});
      this.running = false;
      this.paused = false;
      this.speaking = false;
      this.bargeFrames = 0;
      this.recording = false;
      this.discardCurrent = false;
      this.stream = null;
      this.audioContext = null;
      this.source = null;
      this.analyser = null;
      this.buffer = null;
      this.recorder = null;
      this.queue = [];
      this.processing = false;
      this.speechFrames = 0;
      this.noiseFloor = 0.005;
      this.thresholdNow = 0.02;
      this.voiceTime = 0;
      this.segmentStart = 0;
      this.segmentPeak = 0;
      this.segmentVoiceFrames = 0;
      this.segmentFrames = 0;
      this.timer = null;
      this.state = 'idle';
      this.lastError = '';
      this.lastText = '';
      this.level = 0;
      this.generation = 0;
      this.startPromise = null;
      this.calibrating = false;
      this.calibrationStart = 0;
      this.calibrationSamples = [];
      this.sttAbort = null;
    }

    static isSupported() {
      return typeof navigator !== 'undefined' && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && typeof MediaRecorder !== 'undefined';
    }

    setLanguage(lang) {
      this.opts.lang = lang || this.opts.lang;
    }

    _emitState() {
      try { if (this.opts.onStateChange) this.opts.onStateChange({ state: this.state, level: this.level, error: this.lastError, transcribing: this.processing }); } catch (e) { /* ignore */ }
    }

    async start() {
      if (this.running) return;
      if (this.startPromise) return this.startPromise;
      if (!ContinuousVoice.isSupported()) {
        this.state = 'error';
        this.lastError = 'Микрофон недоступен в этом окружении.';
        this._emitState();
        throw new Error(this.lastError);
      }
      this.startPromise = (async () => {
        try {
          try {
            this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 } });
          } catch (first) {
            if (first && (first.name === 'OverconstrainedError' || first.name === 'TypeError')) {
              this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            } else {
              throw first;
            }
          }
          if (!this.stream) throw new Error('микрофон не вернул аудиопоток');
          var AC = global.AudioContext || global.webkitAudioContext;
          this.audioContext = new AC();
          if (this.audioContext.state === 'suspended') { try { await this.audioContext.resume(); } catch (e) { /* ignore */ } }
          this.source = this.audioContext.createMediaStreamSource(this.stream);
          this.analyser = this.audioContext.createAnalyser();
          this.analyser.fftSize = 1024;
          this.analyser.smoothingTimeConstant = 0.3;
          this.source.connect(this.analyser);
          this.buffer = new Float32Array(this.analyser.fftSize);
          this.generation++;
          this.running = true;
          this.paused = false;
          this.recording = false;
          this.processing = false;
          this.queue = [];
          this.speechFrames = 0;
          this.noiseFloor = 0.005;
          this.calibrationSamples = [];
          this.calibrationStart = nowCheck();
          this.calibrating = true;
          this.lastError = '';
          this.state = 'listening';
          this._emitState();
          var self = this;
          this.timer = global.setInterval(function () { self._tick(); }, 55);
        } catch (error) {
          this.lastError = errorText(error);
          this.state = 'error';
          this._emitState();
          this._releaseStream();
          throw new Error(this.lastError);
        } finally {
          this.startPromise = null;
        }
      })();
      return this.startPromise;
    }

    _releaseStream() {
      try { if (this.sttAbort) { this.sttAbort.abort(); this.sttAbort = null; } } catch (e) { /* ignore */ }
      try { if (this.recorder && this.recorder.state !== 'inactive') { this.discardCurrent = true; this.recorder.stop(); } } catch (e) { /* ignore */ }
      this.recorder = null;
      this.recording = false;
      try { this.stream && this.stream.getTracks().forEach(function (track) { try { track.stop(); } catch (e) { /* ignore */ } }); } catch (e) { /* ignore */ }
      this.stream = null;
      try { this.audioContext && this.audioContext.close(); } catch (e) { /* ignore */ }
      this.audioContext = null;
      this.source = null;
      this.analyser = null;
    }

    stop() {
      this.running = false;
      this.generation++;
      if (this.timer !== null) { try { global.clearInterval(this.timer); } catch (e) { /* ignore */ } this.timer = null; }
      var wasState = this.state;
      this.state = 'idle';
      this.calibrating = false;
      this.queue = [];
      this.recording = false;
      this.processing = false;
      this.speechFrames = 0;
      this.speaking = false;
      this.bargeFrames = 0;
      this.level = 0;
      this._releaseStream();
      if (wasState !== 'idle') this._emitState();
    }

    /** Backward-compatible alias used by older clients. */
    setPaused(value) { this.setSpeaking(!!value); }

    /**
     * Narration state. While SkalDeep speaks, the microphone stays monitored for a clearly louder,
     * sustained human voice (barge-in). Saying “стоп”, “пауза” or a new instruction interrupts the
     * voice immediately and starts capturing that phrase without any extra button press.
     */
    setSpeaking(value) {
      var next = !!value;
      if (this.speaking === next) return;
      this.speaking = next;
      this.bargeFrames = 0;
      this.speechFrames = 0;
      if (next) {
        if (this.recording) { this.discardCurrent = true; this._stopSegment(true); }
        if (this.running) { this.state = 'listening'; this._emitState(); }
      } else {
        // Narration finished naturally: recalibrate briefly so trailing echo is not taken for speech.
        this.calibrationSamples = [];
        this.calibrationStart = nowCheck();
        this.calibrating = true;
        if (this.running && !this.recording && !this.processing) { this.state = 'listening'; this._emitState(); }
      }
    }

    _tick() {
      if (!this.running || !this.analyser || this.paused) return;
      try {
        this.analyser.getFloatTimeDomainData(this.buffer);
        var sum = 0;
        for (var i = 0; i < this.buffer.length; i++) sum += this.buffer[i] * this.buffer[i];
        var rms = Math.sqrt(sum / this.buffer.length);
        this.level = rms;
        var now = nowCheck();
        if (this.speaking) {
          // Echo-cancelled TTS playback is much quieter than a close human voice. Require a strong,
          // sustained signal so SkalDeep does not interrupt itself on its own narration.
          if (this.opts.bargeIn !== false) {
            var bargeLevel = Math.max(this.opts.bargeThreshold || 0.085, this.noiseFloor * 4 + 0.03);
            if (rms > bargeLevel) this.bargeFrames++; else this.bargeFrames = Math.max(0, this.bargeFrames - 2);
            if (this.bargeFrames >= 9) {
              this.bargeFrames = 0;
              this.speaking = false;
              try { if (this.opts.onBargeIn) this.opts.onBargeIn(); } catch (e) { /* ignore */ }
              this.speechFrames = 2;
              this.calibrating = false;
              this._startSegment(now, Math.max(this.opts.threshold, this.noiseFloor * 1.9 + 0.008));
            }
          }
          return;
        }
        if (this.calibrating) {
          this.calibrationSamples.push(rms);
          if (this.calibrationSamples.length >= 7 || now - this.calibrationStart >= 420) {
            var sorted = this.calibrationSamples.slice().sort(function (a, b) { return a - b; });
            var low = sorted[Math.floor(sorted.length * 0.35)] || sorted[0] || rms;
            // Use a low percentile as the ambient floor, clamping so a loud start does not deafen the VAD.
            this.noiseFloor = Math.max(0.0025, Math.min(0.12, low * 1.15));
            this.calibrating = false;
          }
          return;
        }
        var threshold = Math.max(this.opts.threshold, this.noiseFloor * 1.9 + 0.008);
        this.thresholdNow = threshold;
        if (!this.recording) {
          if (rms < threshold) {
            this.noiseFloor = this.noiseFloor * 0.94 + Math.max(0.001, Math.min(rms, threshold * 0.8)) * 0.06;
            this.speechFrames = Math.max(0, this.speechFrames - 1);
          } else {
            this.speechFrames++;
            if (this.speechFrames >= 3) this._startSegment(now, threshold);
          }
        } else {
          this.segmentFrames++;
          if (rms > this.segmentPeak) this.segmentPeak = rms;
          if (rms > threshold * 0.82 || rms > this.noiseFloor * 1.5) {
            this.segmentVoiceFrames++;
            this.voiceTime = now;
          }
          if (now - this.voiceTime >= this.opts.silenceMs || now - this.segmentStart >= this.opts.maxSegmentMs) {
            this._stopSegment(false);
          }
        }
      } catch (e) { /* never let one bad audio frame stop continuous listening */ }
    }

    _startSegment(now, threshold) {
      if (!this.running || this.recording || !this.stream) return;
      var mime = pickMime();
      var self = this;
      var collector = [];
      var recorder;
      try {
        recorder = mime ? new MediaRecorder(this.stream, { mimeType: mime, audioBitsPerSecond: 64000 }) : new MediaRecorder(this.stream);
      } catch (e) {
        try { recorder = new MediaRecorder(this.stream); } catch (e2) { this.lastError = errorText(e2); return; }
      }
      this.recorder = recorder;
      this.collector = collector;
      this.recording = true;
      this.discardCurrent = false;
      this.segmentStart = now || nowCheck();
      this.voiceTime = this.segmentStart;
      this.segmentPeak = 0;
      this.segmentVoiceFrames = 0;
      this.segmentFrames = 0;
      this.thresholdNow = threshold || this.opts.threshold;
      this.state = 'speech';
      this._emitState();
      recorder.ondataavailable = function (event) { if (event.data && event.data.size > 0) collector.push(event.data); };
      recorder.onerror = function () {
        self.recording = false;
        self.recorder = null;
        if (self.running) { self.state = 'listening'; self._emitState(); }
      };
      recorder.onstop = function () {
        var wasDiscard = self.discardCurrent;
        self.discardCurrent = false;
        self.recording = false;
        if (self.recorder === recorder) self.recorder = null;
        var elapsed = nowCheck() - self.segmentStart;
        var peak = self.segmentPeak;
        var voiced = self.segmentVoiceFrames;
        var threshold = self.thresholdNow || self.opts.threshold;
        self.segmentPeak = 0;
        self.segmentVoiceFrames = 0;
        self.segmentFrames = 0;
        if (wasDiscard || !self.running) return;
        var type = recorder.mimeType || mime || 'audio/webm';
        var blob = new Blob(collector, { type: type });
        var strongSpeech = peak >= threshold * 1.08 && voiced >= 2 && elapsed >= self.opts.minSegmentMs && blob.size >= 800;
        if (!strongSpeech) {
          // Steady room noise crossed the low threshold but never looked like speech. Raise the
          // ambient floor slightly and do NOT send it to Whisper (prevents endless "Распознаю…").
          self.noiseFloor = Math.min(0.12, self.noiseFloor * 0.82 + Math.min(peak, threshold * 1.25) * 0.18);
          if (!self.processing && !self.recording) { self.state = 'listening'; self._emitState(); }
          return;
        }
        if (self.queue.length >= (self.opts.maxQueue || 2)) self.queue.shift();
        self.queue.push(blob);
        self._processQueue();
      };
      try { recorder.start(100); } catch (e) {
        this.recording = false;
        this.recorder = null;
        this.lastError = errorText(e);
        this.state = 'listening';
        this._emitState();
      }
    }

    _stopSegment(discard) {
      if (!this.recorder) { this.recording = false; return; }
      this.discardCurrent = !!discard || this.discardCurrent;
      try {
        if (this.recorder.state !== 'inactive') this.recorder.stop();
        else { this.recording = false; this.recorder = null; }
      } catch (e) {
        this.recording = false;
        this.recorder = null;
      }
    }

    _processQueue() {
      if (this.processing) return;
      this.processing = true;
      var self = this;
      var myGeneration = this.generation;
      (async function () {
        while (self.running && myGeneration === self.generation && self.queue.length) {
          var blob = self.queue.shift();
          if (!self.recording) { self.state = 'transcribing'; self._emitState(); }
          var controller = new AbortController();
          self.sttAbort = controller;
          var timer = setTimeout(function () { try { controller.abort(); } catch (e) { /* ignore */ } }, self.opts.sttTimeoutMs || 35000);
          try {
            var response = await fetch(self.opts.sttUrl || '/api/stt/transcribe', { method: 'POST', headers: { 'content-type': blob.type || 'audio/webm' }, body: blob, signal: controller.signal });
            var data = await response.json().catch(function () { return {}; });
            if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : (data.error && data.error.message) || ('STT HTTP ' + response.status));
            var text = String(data.text || '').replace(/\s+/g, ' ').trim();
            if (self.running && myGeneration === self.generation) {
              if (text) {
                self.lastText = text;
                if (!self.recording) self.state = 'listening';
                self._emitState();
                try { if (self.opts.onFinal) self.opts.onFinal(text); } catch (e) { /* ignore handler errors */ }
              } else if (!self.recording) {
                self.state = 'listening';
                self._emitState();
              }
            }
          } catch (error) {
            if (self.running && myGeneration === self.generation) {
              self.lastError = error && error.name === 'AbortError' ? 'распознавание речи не ответило вовремя' : String(error && error.message || error);
              try { if (self.opts.onError) self.opts.onError(self.lastError); } catch (e) { /* ignore */ }
              if (!self.recording) { self.state = 'listening'; self._emitState(); }
            }
          } finally {
            clearTimeout(timer);
            if (self.sttAbort === controller) self.sttAbort = null;
          }
        }
        if (myGeneration === self.generation) {
          self.processing = false;
          if (self.running && !self.recording && self.state === 'transcribing') { self.state = 'listening'; self._emitState(); }
        }
      })();
    }
  }

  function nowCheck() { return (global.performance && performance.now) ? performance.now() : Date.now(); }

  function cleanForSpeech(text) {
    return String(text || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, ' ссылка ')
      .replace(/[*_#>~|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function splitForSpeech(text, maxChars) {
    var clean = cleanForSpeech(text);
    if (!clean) return [];
    if (clean.length <= maxChars) return [clean];
    var parts = [];
    var sentences = clean.match(/[^.!?…]+[.!?…]*\s*/g) || [clean];
    var current = '';
    sentences.forEach(function (sentence) {
      sentence = sentence.trim();
      if (!sentence) return;
      if ((current + ' ' + sentence).trim().length > maxChars) {
        if (current) parts.push(current.trim());
        while (sentence.length > maxChars) { parts.push(sentence.slice(0, maxChars)); sentence = sentence.slice(maxChars); }
        current = sentence;
      } else {
        current = (current ? current + ' ' : '') + sentence;
      }
    });
    if (current.trim()) parts.push(current.trim());
    return parts;
  }

  class SkalDeepSpeech {
    constructor(options) {
      this.opts = Object.assign({ lang: 'ru-RU', ttsUrl: '/api/tts', maxChars: 320, playbackTimeoutMs: 22000, ttsTimeoutMs: 20000 }, options || {});
      this.enabled = true;
      this.queue = [];
      this.playing = false;
      this.speaking = false;
      this.generation = 0;
      this.currentAudio = null;
      this.currentUrl = null;
      this.lang = this.opts.lang;
      this.failures = 0;
      this.ttsBroken = false;
      this.finishCurrent = null;
    }
    setLanguage(lang) { this.lang = lang || 'ru-RU'; this.opts.lang = this.lang; }
    setEnabled(enabled) {
      var next = !!enabled;
      if (!next) this.stop();
      else if (!this.enabled && this.ttsBroken) { this.ttsBroken = false; this.failures = 0; }
      this.enabled = next;
    }
    _setSpeaking(value) {
      if (this.speaking === value) return;
      this.speaking = value;
      try { if (this.opts.onSpeaking) this.opts.onSpeaking(value); } catch (e) { /* ignore */ }
    }
    speak(text) {
      if (!this.enabled) return;
      var parts = splitForSpeech(text, this.opts.maxChars || 320);
      if (!parts.length) return;
      for (var i = 0; i < parts.length; i++) this.queue.push(parts[i]);
      if (!this.playing) this._next();
    }
    /** Stop narration immediately (also used for barge-in: the user spoke over SkalDeep). */
    stop() {
      this.generation++;
      this.queue = [];
      this.playing = false;
      if (this.currentAudio) { try { this.currentAudio.pause(); } catch (e) { /* ignore */ } this.currentAudio = null; }
      if (this.currentUrl) { try { URL.revokeObjectURL(this.currentUrl); } catch (e) { /* ignore */ } this.currentUrl = null; }
      try { if (global.speechSynthesis) global.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
      var finish = this.finishCurrent; this.finishCurrent = null;
      if (finish) { try { finish(); } catch (e) { /* ignore */ } }
      this._setSpeaking(false);
    }
    async _next() {
      if (this.playing) return;
      var text = this.queue.shift();
      if (!text || !this.enabled) { this._setSpeaking(false); return; }
      this.playing = true;
      this._setSpeaking(true);
      var myGeneration = this.generation;
      var self = this;
      var ok = false;
      var fallbackReason = '';
      try {
        if (!this.ttsBroken) {
          try {
            var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            var abortTimer = controller ? setTimeout(function () { try { controller.abort(); } catch (e) { /* ignore */ } }, this.opts.ttsTimeoutMs || 20000) : null;
            var response;
            try {
              response = await fetch(this.opts.ttsUrl || '/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text, lang: this.lang }), ...(controller ? { signal: controller.signal } : {}) });
            } finally { if (abortTimer) clearTimeout(abortTimer); }
            if (response.status === 503) this.ttsBroken = true; // no system voices on this machine: skip the network next time
            if (!response.ok) throw new Error('TTS HTTP ' + response.status);
            var blob = await response.blob();
            if (myGeneration !== this.generation) return;
            if (!blob || blob.size < 40) throw new Error('empty TTS audio');
            var url = URL.createObjectURL(blob);
            this.currentUrl = url;
            var audio = new Audio(url);
            audio.preload = 'auto';
            this.currentAudio = audio;
            await new Promise(function (resolve, reject) {
              var settled = false;
              var finish = function (success) { if (settled) return; settled = true; clearTimeout(timer); self.finishCurrent = null; if (self.currentAudio === audio) { try { audio.pause(); } catch (e) { /* ignore */ } } if (success) resolve(); else reject(new Error('audio playback failed')); };
              self.finishCurrent = function () { finish(false); };
              audio.onended = function () { finish(true); };
              audio.onerror = function () { finish(false); };
              var timer = setTimeout(function () {
                // Data loaded but playback never started (autoplay/audio device issue): treat as failure.
                // A genuinely long clip keeps playing until 'ended'.
                if (!audio.ended && audio.currentTime < 0.05) finish(false);
                else if (!audio.ended) { audio.onended = function () { finish(true); }; }
              }, Math.max(2500, Math.min(4500, text.length * 45)));
              try {
                var promise = audio.play();
                if (promise && promise.then) promise.catch(function () { finish(false); });
              } catch (e) { finish(false); }
            });
            this.failures = 0;
            ok = true;
          } catch (e) {
            this.failures++;
            fallbackReason = String(e && e.message || e);
            if (this.failures >= 3) this.ttsBroken = true;
          }
        }
      } finally {
        if (this.currentAudio) { try { this.currentAudio.pause(); } catch (e) { /* ignore */ } this.currentAudio = null; }
        if (this.currentUrl) { try { URL.revokeObjectURL(this.currentUrl); } catch (e) { /* ignore */ } this.currentUrl = null; }
      }
      if (myGeneration !== this.generation || !this.enabled) return;
      if (!ok) {
        try { await this._browserSpeak(text, myGeneration); } catch (e) { /* ignore */ }
      }
      if (myGeneration !== this.generation) return;
      this.playing = false;
      if (this.queue.length && this.enabled) this._next();
      else { this.playing = false; this._setSpeaking(false); }
    }
    _browserSpeak(text, generation) {
      var self = this;
      return new Promise(function (resolve) {
        if (!global.speechSynthesis || !global.SpeechSynthesisUtterance) { resolve(); return; }
        try {
          var synth = global.speechSynthesis;
          var utterance = new SpeechSynthesisUtterance(text);
          utterance.lang = self.lang;
          utterance.rate = 1.04;
          utterance.pitch = 1;
          var voices = synth.getVoices ? synth.getVoices() : [];
          var prefix = String(self.lang).slice(0, 2).toLowerCase();
          var voice = null;
          for (var i = 0; i < voices.length; i++) { if (String(voices[i].lang || '').toLowerCase().indexOf(prefix) === 0) { voice = voices[i]; break; } }
          if (voice) utterance.voice = voice;
          var settled = false;
          var finish = function () { if (settled) return; settled = true; self.finishCurrent = null; resolve(); };
          self.finishCurrent = finish;
          utterance.onend = finish; utterance.onerror = finish;
          setTimeout(finish, Math.max(4000, Math.min(28000, text.length * 140)));
          try { synth.resume(); } catch (e) { /* ignore */ }
          synth.speak(utterance);
          var timer = setInterval(function () {
            if (generation !== self.generation) { clearInterval(timer); try { synth.cancel(); } catch (e) { /* ignore */ } finish(); }
            else if (!synth.speaking && !synth.pending) { clearInterval(timer); finish(); }
          }, 180);
        } catch (e) { resolve(); }
      });
    }
  }

  global.SkalDeepVoice = ContinuousVoice;
  global.SkalDeepSpeech = SkalDeepSpeech;
})(typeof window !== 'undefined' ? window : globalThis);
