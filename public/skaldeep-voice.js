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
        silenceMs: 720,
        maxSegmentMs: 13000,
        minSegmentMs: 320,
        threshold: 0.016,
      }, options || {});
      this.running = false;
      this.paused = false;
      this.recording = false;
      this.discardCurrent = false;
      this.stream = null;
      this.audioContext = null;
      this.source = null;
      this.analyser = null;
      this.buffer = null;
      this.recorder = null;
      this.chunks = [];
      this.queue = [];
      this.processing = false;
      this.speechFrames = 0;
      this.noiseFloor = 0.006;
      this.voiceTime = 0;
      this.segmentStart = 0;
      this.timer = null;
      this.state = 'idle';
      this.lastError = '';
      this.lastText = '';
      this.level = 0;
      this.generation = 0;
      this.startPromise = null;
    }

    static isSupported() {
      return typeof navigator !== 'undefined' && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && typeof MediaRecorder !== 'undefined';
    }

    setLanguage(lang) {
      this.opts.lang = lang || this.opts.lang;
    }

    _emitState() {
      try { if (this.opts.onStateChange) this.opts.onStateChange({ state: this.state, level: this.level, error: this.lastError }); } catch (e) { /* ignore */ }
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
            this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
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
          this.analyser.smoothingTimeConstant = 0.35;
          this.source.connect(this.analyser);
          this.buffer = new Float32Array(this.analyser.fftSize);
          this.running = true;
          this.paused = false;
          this.speechFrames = 0;
          this.noiseFloor = 0.006;
          this.state = 'listening';
          this.lastError = '';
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
      this.queue = [];
      this.recording = false;
      this.speechFrames = 0;
      this.level = 0;
      this._releaseStream();
      if (wasState !== 'idle') this._emitState();
    }

    setPaused(value) {
      var next = !!value;
      if (this.paused === next) return;
      this.paused = next;
      this.speechFrames = 0;
      if (this.paused) {
        if (this.recording) { this.discardCurrent = true; this._stopSegment(true); }
        if (this.running) { this.state = 'listening'; this._emitState(); }
      } else {
        this.noiseFloor = 0.006;
        this.voiceTime = 0;
        this.segmentStart = 0;
        if (this.running && !this.processing && !this.recording) { this.state = 'listening'; this._emitState(); }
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
        var threshold = Math.max(this.opts.threshold, this.noiseFloor * 3.1);
        var now = (global.performance && performance.now) ? performance.now() : Date.now();
        if (!this.recording) {
          if (rms < threshold) {
            this.noiseFloor = this.noiseFloor * 0.93 + rms * 0.07;
            this.speechFrames = Math.max(0, this.speechFrames - 1);
          } else {
            this.speechFrames++;
            if (this.speechFrames >= 2) this._startSegment(now);
          }
        } else {
          if (rms > threshold * 0.62) this.voiceTime = now;
          if (now - this.voiceTime >= this.opts.silenceMs || now - this.segmentStart >= this.opts.maxSegmentMs) this._stopSegment(false);
        }
      } catch (e) { /* never let one bad audio frame stop continuous listening */ }
    }

    _startSegment(now) {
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
      this.chunks = collector;
      this.recorder = recorder;
      this.recording = true;
      this.discardCurrent = false;
      this.segmentStart = now || Date.now();
      this.voiceTime = this.segmentStart;
      this.state = 'speech';
      this._emitState();
      recorder.ondataavailable = function (event) { if (event.data && event.data.size > 0) collector.push(event.data); };
      recorder.onerror = function () {
        self.recording = false;
        self.recorder = null;
        if (self.running) { self.state = 'listening'; self._emitState(); }
      };
      recorder.onstop = function () {
        var discard = self.discardCurrent;
        self.discardCurrent = false;
        self.recording = false;
        if (self.recorder === recorder) self.recorder = null;
        if (discard || !self.running) return;
        var type = recorder.mimeType || mime || 'audio/webm';
        var blob = new Blob(collector, { type: type });
        var elapsed = (nowCheck()) - self.segmentStart;
        if (blob.size < 500 || elapsed < self.opts.minSegmentMs) {
          if (!self.processing) { self.state = 'listening'; self._emitState(); }
          return;
        }
        self.queue.push(blob);
        self._processQueue();
      };
      try { recorder.start(100); } catch (e) {
        this.recording = false;
        this.recorder = null;
        this.lastError = errorText(e);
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
      (async function () {
        while (self.running && self.queue.length) {
          var blob = self.queue.shift();
          if (!self.recording) { self.state = 'transcribing'; self._emitState(); }
          try {
            var response = await fetch(self.opts.sttUrl || '/api/stt/transcribe', { method: 'POST', headers: { 'content-type': blob.type || 'audio/webm' }, body: blob });
            var data = await response.json().catch(function () { return {}; });
            if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : (data.error && data.error.message) || ('STT HTTP ' + response.status));
            var text = String(data.text || '').replace(/\s+/g, ' ').trim();
            if (text && self.running) {
              self.lastText = text;
              if (!self.recording) { self.state = 'listening'; self._emitState(); }
              try { if (self.opts.onFinal) self.opts.onFinal(text); } catch (e) { /* ignore handler errors */ }
            }
          } catch (error) {
            self.lastError = String(error && error.message || error);
            try { if (self.opts.onError) self.opts.onError(self.lastError); } catch (e) { /* ignore */ }
            if (self.running && !self.recording) { self.state = 'listening'; self._emitState(); }
          }
        }
        self.processing = false;
        if (self.running && !self.recording && self.state === 'transcribing') { self.state = 'listening'; self._emitState(); }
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
      this.opts = Object.assign({ lang: 'ru-RU', ttsUrl: '/api/tts', maxChars: 380 }, options || {});
      this.enabled = true;
      this.queue = [];
      this.playing = false;
      this.speaking = false;
      this.generation = 0;
      this.currentAudio = null;
      this.currentUrl = null;
      this.lang = this.opts.lang;
    }
    setLanguage(lang) { this.lang = lang || 'ru-RU'; this.opts.lang = this.lang; }
    setEnabled(enabled) { this.enabled = !!enabled; if (!this.enabled) this.stop(); }
    _setSpeaking(value) {
      if (this.speaking === value) return;
      this.speaking = value;
      try { if (this.opts.onSpeaking) this.opts.onSpeaking(value); } catch (e) { /* ignore */ }
    }
    speak(text) {
      if (!this.enabled) return;
      var parts = splitForSpeech(text, this.opts.maxChars || 380);
      if (!parts.length) return;
      for (var i = 0; i < parts.length; i++) this.queue.push(parts[i]);
      if (!this.playing) this._next();
    }
    stop() {
      this.generation++;
      this.queue = [];
      this.playing = false;
      if (this.currentAudio) { try { this.currentAudio.pause(); } catch (e) { /* ignore */ } this.currentAudio = null; }
      if (this.currentUrl) { try { URL.revokeObjectURL(this.currentUrl); } catch (e) { /* ignore */ } this.currentUrl = null; }
      try { if (global.speechSynthesis) global.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
      this._setSpeaking(false);
    }
    async _next() {
      if (this.playing) return;
      var text = this.queue.shift();
      if (!text || !this.enabled) { this._setSpeaking(false); return; }
      this.playing = true;
      this._setSpeaking(true);
      var myGeneration = this.generation;
      var ok = false;
      try {
        var response = await fetch(this.opts.ttsUrl || '/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text, lang: this.lang }) });
        if (!response.ok) throw new Error('TTS HTTP ' + response.status);
        var blob = await response.blob();
        if (myGeneration !== this.generation) return;
        var url = URL.createObjectURL(blob);
        this.currentUrl = url;
        var audio = new Audio(url);
        this.currentAudio = audio;
        await new Promise(function (resolve, reject) {
          var settled = false;
          var done = function (okPlay) { if (settled) return; settled = true; if (okPlay) resolve(); else reject(new Error('audio playback failed')); };
          audio.onended = function () { done(true); };
          audio.onerror = function () { done(false); };
          try {
            var promise = audio.play();
            if (promise && promise.then) promise.catch(function () { done(false); });
          } catch (e) { done(false); }
          setTimeout(function () { if (audio.ended) done(true); }, Math.max(4000, Math.min(120000, text.length * 160 + 2500)));
        });
        ok = true;
      } catch (e) {
        ok = false;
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
      else this._setSpeaking(false);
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
          var finish = function () { if (settled) return; settled = true; resolve(); };
          utterance.onend = finish; utterance.onerror = finish;
          setTimeout(finish, Math.max(4000, Math.min(25000, text.length * 130)));
          try { synth.resume(); } catch (e) { /* ignore */ }
          synth.speak(utterance);
          var check = setInterval(function () { if (generation !== self.generation) { clearInterval(check); try { synth.cancel(); } catch (e) { /* ignore */ } finish(); } }, 150);
        } catch (e) { resolve(); }
      });
    }
  }

  global.SkalDeepVoice = ContinuousVoice;
  global.SkalDeepSpeech = SkalDeepSpeech;
})(typeof window !== 'undefined' ? window : globalThis);
