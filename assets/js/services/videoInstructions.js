(function () {
  const configured = window.HOHO_ENV?.VIDEO_INSTRUCTIONS_URL;
  if (!configured) return;
  const base = new URL(configured);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname))) return;
  const sb = window.HoHoSupabase?.client;
  if (!sb) return;

  const recorder = document.getElementById('videoRecorderDialog');
  const viewer = document.getElementById('videoViewerDialog');
  const sent = document.getElementById('videoSentDialog');
  const setup = document.getElementById('taskVideoSetup');
  const notice = document.getElementById('taskVideoNotice');
  const info = document.getElementById('videoCaptureStatus');
  const preview = document.getElementById('videoPreview');
  const player = document.getElementById('instructionPlayer');
  const startButton = document.getElementById('videoStart');
  const stopButton = document.getElementById('videoStop');
  const retryButton = document.getElementById('videoRetry');
  const draftLabel = document.getElementById('taskVideoDraft');
  let recipient = null;
  let userId = null;
  let canSend = false;
  let draft = null;
  let active = false;
  let rows = [];
  let playing = null;
  let refreshing = false;
  let stopCapture;
  const chunkSize = 2 * 1024 * 1024;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function api(id, endpoint, options) {
    const { data } = await sb.auth.getSession();
    if (!data.session) throw new Error('Login HoHo diperlukan.');
    const response = await fetch(new URL('/videos/' + id + '/' + endpoint, base), {
      ...options, headers: { Authorization: 'Bearer ' + data.session.access_token },
      signal: AbortSignal.timeout(35000)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Video server tidak tersedia.');
    return result;
  }

  function renderDraft() {
    setup.hidden = !recipient;
    draftLabel.textContent = draft?.recipient !== recipient ? '' :
      (draft.ready ? 'Video siap dikirim' : 'Video belum siap');
    document.getElementById('taskVideoRemove').hidden = !draft || draft.recipient !== recipient || active;
    document.getElementById('explainWithVideo').disabled = active;
  }

  async function uploadPending(job) {
    while (job.pending.length) {
      const blob = job.pending[0];
      const end = job.offset + blob.size;
      let result;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          result = await api(job.id, 'upload?offset=' + job.offset, { method: 'PUT', body: blob });
          break;
        } catch (error) {
          if (attempt === 3) throw error;
          await sleep(700 * (attempt + 1));
        }
      }
      if (result.offset !== end) throw new Error('Posisi upload berbeda. Rekam ulang untuk membuat file baru.');
      job.offset = end;
      job.pending.shift();
      job.buffered -= blob.size;
    }
  }

  function flush(job) {
    if (!job.upload) {
      job.upload = uploadPending(job).finally(() => { job.upload = null; });
    }
    return job.upload;
  }

  async function playable(video, id) {
    const grant = await api(id, 'play', { method: 'POST' });
    video.src = new URL(grant.path, base);
  }

  async function finish(job) {
    if (job.finishing || job.ready) return;
    job.finishing = true;
    retryButton.disabled = true;
    try {
      info.textContent = 'Mengunggah video…';
      await flush(job);
      if (!job.offset) throw new Error('Tidak ada data rekaman. Coba rekam ulang.');
      info.textContent = 'Menyiapkan MP4…';
      let result = await api(job.id, 'finish?size=' + job.offset, { method: 'POST' });
      const waitUntil = Date.now() + 120000;
      while (result.state === 'processing' && Date.now() < waitUntil) {
        await sleep(3000);
        result = await api(job.id, 'status', { method: 'GET' });
      }
      if (result.state === 'processing') throw new Error('Video masih diproses. Klik Lanjutkan upload untuk cek lagi.');
      if (result.state !== 'ready') throw new Error('Pemrosesan gagal. Coba lagi atau rekam ulang.');
      job.ready = true;
      await playable(preview, job.id);
      preview.controls = true;
      preview.muted = false;
      info.textContent = 'Video siap. Tutup recorder, lalu klik Add Task untuk mengirim.';
      retryButton.hidden = true;
    } catch (error) {
      info.textContent = error.message;
      retryButton.hidden = job.ready;
    } finally {
      job.finishing = false;
      retryButton.disabled = false;
      active = false;
      renderDraft();
    }
  }

  function compose(screen, camera) {
    if (!camera) return { track: screen.getVideoTracks()[0], dispose() {} };
    const fromStream = stream => {
      const video = document.createElement('video');
      video.srcObject = stream; video.muted = true; video.playsInline = true;
      video.play().catch(() => {});
      return video;
    };
    const display = fromStream(screen);
    const face = fromStream(camera);
    const canvas = document.createElement('canvas');
    const { width = 1280, height = 720 } = screen.getVideoTracks()[0].getSettings();
    const ratio = Math.min(1, 1920 / width, 1080 / height);
    canvas.width = Math.max(2, Math.floor(width * ratio / 2) * 2);
    canvas.height = Math.max(2, Math.floor(height * ratio / 2) * 2);
    const ctx = canvas.getContext('2d');
    let frame;
    const draw = () => {
      if (display.readyState >= 2) ctx.drawImage(display, 0, 0, canvas.width, canvas.height);
      if (face.readyState >= 2) {
        const size = Math.round(canvas.width * .17);
        const side = Math.min(face.videoWidth, face.videoHeight);
        ctx.save();
        ctx.beginPath();
        ctx.arc(canvas.width - size / 2 - 16, canvas.height - size / 2 - 16, size / 2, 0, 2 * Math.PI);
        ctx.clip();
        ctx.drawImage(face, (face.videoWidth - side) / 2, (face.videoHeight - side) / 2, side, side,
          canvas.width - size - 16, canvas.height - size - 16, size, size);
        ctx.restore();
      }
      frame = display.requestVideoFrameCallback(draw);
    };
    frame = display.requestVideoFrameCallback(draw);
    const [track] = canvas.captureStream(24).getVideoTracks();
    return { track, dispose() {
      display.cancelVideoFrameCallback(frame);
      display.srcObject = face.srcObject = null;
      track.stop();
    } };
  }

  async function begin() {
    const target = recipient;
    const devices = navigator.mediaDevices;
    const mimeType = ['video/webm;codecs=vp8,opus', 'video/webm'].find(type =>
      window.MediaRecorder?.isTypeSupported(type));
    if (!target || !devices?.getDisplayMedia || !mimeType) {
      info.textContent = 'Buka HoHo lewat HTTPS di Chrome desktop untuk merekam.';
      return;
    }
    startButton.disabled = true;
    active = true;
    renderDraft();
    let screen, inputs, picture;
    const release = () => {
      picture?.dispose();
      [screen, inputs].forEach(stream => stream?.getTracks().forEach(track => track.stop()));
    };
    try {
      info.textContent = 'Pilih layar, window, atau tab…';
      screen = await devices.getDisplayMedia({ video: { width: { ideal: 1920, max: 1920 },
        height: { ideal: 1080, max: 1080 }, frameRate: { ideal: 24, max: 30 } }, audio: false });
      const video = document.getElementById('videoCamera').checked;
      const audio = document.getElementById('videoMic').checked;
      if (video || audio) inputs = await devices.getUserMedia({ video, audio });
      if (screen.getVideoTracks()[0].readyState !== 'live' || recipient !== target) throw new Error('Sumber rekaman sudah ditutup.');
      if (draft) {
        await api(draft.id, 'draft', { method: 'DELETE' });
        draft = null;
      }
      const { data, error } = await sb.from('video_instructions').insert({ recipient_id: target }).select('id').single();
      if (error) throw error;
      picture = compose(screen, video ? inputs : null);
      const stream = new MediaStream([picture.track, ...(inputs?.getAudioTracks() || [])]);
      const capture = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 1800000, audioBitsPerSecond: 96000 });
      const job = { id: data.id, recipient: target, offset: 0, pending: [], buffered: 0 };
      draft = job;
      preview.removeAttribute('src');
      preview.srcObject = stream;
      preview.controls = false;
      preview.muted = true;
      preview.play().catch(() => {});
      const stop = () => { if (capture.state !== 'inactive') capture.stop(); };
      stopCapture = stop;
      stopButton.onclick = stop;
      screen.getVideoTracks()[0].addEventListener('ended', stop, { once: true });
      capture.ondataavailable = ({ data: blob }) => {
        if (!blob.size) return;
        for (let offset = 0; offset < blob.size; offset += chunkSize) {
          job.pending.push(blob.slice(offset, offset + chunkSize));
        }
        job.buffered += blob.size;
        flush(job).catch(error => { info.textContent = error.message; stop(); });
        if (job.buffered > 64 * 1024 * 1024) stop();
      };
      capture.onstop = () => {
        release();
        stopCapture = null;
        preview.srcObject = null;
        stopButton.disabled = true;
        if (job.buffered > 64 * 1024 * 1024) {
          info.textContent = 'Rekaman berhenti karena koneksi tertinggal. Klik Lanjutkan upload untuk menyimpan bagian yang terekam.';
          retryButton.hidden = false;
          active = false;
          renderDraft();
        } else finish(job);
        startButton.disabled = false;
      };
      capture.onerror = stop;
      capture.start(2000);
      stopButton.disabled = false;
      info.textContent = 'Sedang merekam…';
    } catch (error) {
      release();
      startButton.disabled = false;
      active = false;
      info.textContent = error.message;
      renderDraft();
    }
  }

  function label(row) {
    const progress = Array.isArray(row.video_instruction_progress) ? row.video_instruction_progress[0] : row.video_instruction_progress;
    const watched = progress?.watched_seconds || 0;
    const duration = row.duration_seconds || 0;
    if (!watched) return 'Belum ditonton';
    return (watched >= Math.ceil(duration * .95) ? 'Selesai' : 'Sedang ditonton') +
      ' · ' + time(watched) + ' / ' + time(duration) + ' · terakhir ' + time(progress.last_second);
  }

  function time(value) {
    return Math.floor(value / 60) + ':' + String(value % 60).padStart(2, '0');
  }

  function controls(node, row) {
    node.replaceChildren();
    if (!row) return;
    const button = document.createElement('button');
    button.type = 'button';
    const isNew = row.recipient_id === userId && !row.video_instruction_progress?.length &&
      !row.video_instruction_progress?.opened_at;
    button.textContent = isNew ? 'Video instruction baru · Tonton' : 'Tonton video';
    button.addEventListener('click', () => show(row));
    node.append(button);
    const status = document.createElement('small');
    status.textContent = label(row);
    node.append(status);
  }

  function refreshCards() {
    const incoming = rows.filter(row => row.recipient_id === userId);
    for (const node of document.querySelectorAll('[data-instruction-task]')) {
      controls(node, incoming.find(row => row.task_id === node.dataset.instructionTask));
    }
    const newRows = incoming.filter(row => !row.video_instruction_progress?.length && !row.video_instruction_progress?.opened_at);
    notice.hidden = newRows.length === 0;
    notice.textContent = newRows.length + ' video instruction baru';
    document.getElementById('taskVideoSent').hidden = !canSend;
  }

  async function refresh() {
    if (!userId || document.hidden || refreshing) return;
    refreshing = true;
    const who = userId;
    try {
      const { data, error } = await sb.from('video_instructions')
        .select('id,task_id,created_by,recipient_id,duration_seconds,tasks(*),video_instruction_progress(opened_at,last_second,watched_seconds)')
        .eq('state', 'ready').not('task_id', 'is', null).order('created_at', { ascending: false });
      if (!error && who === userId) {
        rows = data;
        window.dispatchEvent(new CustomEvent('hoho:video-tasks', {
          detail: rows.filter(row => row.recipient_id === userId && row.tasks).map(row => row.tasks)
        }));
        refreshCards();
      }
    } finally { refreshing = false; }
  }

  async function saveProgress(session = playing, mark = false) {
    if (!session || session.row.recipient_id !== userId) return;
    const played = player.played;
    if (session === playing) {
      for (let i = 0; i < played.length; i++) {
        const end = played.end(i);
        const upper = player.ended && end >= player.duration - .25 ? Math.ceil(end) : Math.floor(end);
        for (let sec = Math.ceil(played.start(i)); sec < upper; sec++) {
          if (!session.saved.has(sec)) session.pending.add(sec);
        }
      }
      if (player.readyState >= 1) session.last = Math.floor(player.currentTime || 0);
    }
    if (session.saving) return;
    if (!mark && !session.pending.size && session.last === session.savedLast) return;
    session.saving = true;
    try {
      do {
        const seconds = [...session.pending].slice(0, 120);
        const last = session.last;
        const { error } = await sb.rpc('save_video_instruction_progress', {
          p_video: session.row.id, p_last: last, p_seconds: seconds
        });
        if (error) throw error;
        seconds.forEach(sec => { session.saved.add(sec); session.pending.delete(sec); });
        session.savedLast = last;
      } while (session.pending.size);
    } catch {
      document.getElementById('videoWatchStatus').textContent = 'Progres belum tersimpan. HoHo akan mencoba lagi.';
      if (session.retries++ < 4) setTimeout(() => saveProgress(session, mark), 4000);
    } finally { session.saving = false; }
  }

  async function show(row) {
    const progress = Array.isArray(row.video_instruction_progress) ? row.video_instruction_progress[0] : row.video_instruction_progress;
    const session = { row, last: progress?.last_second || 0, savedLast: progress?.last_second || 0, saved: new Set(), pending: new Set(), retries: 0 };
    playing = session;
    document.getElementById('videoWatchStatus').textContent = row.tasks?.title || 'Video instruction';
    viewer.showModal();
    try {
      await playable(player, row.id);
      player.addEventListener('loadedmetadata', () => {
        if (playing === session && session.last < player.duration - 2) player.currentTime = session.last;
      }, { once: true });
      await saveProgress(session, true);
      refresh();
    } catch (error) { document.getElementById('videoWatchStatus').textContent = error.message; }
  }

  player.addEventListener('error', async () => {
    const session = playing;
    if (!session || session.renewing || session.renewed) return;
    session.renewing = true;
    session.renewed = true;
    const position = player.currentTime || session.last;
    await saveProgress(session);
    try {
      await playable(player, session.row.id);
      if (playing !== session) return;
      player.addEventListener('loadedmetadata', () => { if (playing === session) player.currentTime = position; }, { once: true });
      player.addEventListener('playing', () => { session.renewed = false; }, { once: true });
    } catch (error) { document.getElementById('videoWatchStatus').textContent = error.message; }
    finally { session.renewing = false; }
  });
  for (const name of ['pause', 'ended', 'seeked']) player.addEventListener(name, () => saveProgress());
  viewer.addEventListener('close', () => {
    saveProgress();
    playing = null;
    player.pause(); player.removeAttribute('src'); player.load();
    refresh();
  });
  recorder.addEventListener('cancel', event => { if (active) event.preventDefault(); });
  document.getElementById('videoRecorderClose').onclick = () => { if (!active) recorder.close(); };
  document.getElementById('videoViewerClose').onclick = () => viewer.close();
  document.getElementById('videoSentClose').onclick = () => sent.close();
  document.getElementById('explainWithVideo').onclick = () => {
    recorder.showModal();
    if (draft?.ready && draft.recipient === recipient) playable(preview, draft.id).catch(error => { info.textContent = error.message; });
  };
  document.getElementById('taskVideoRemove').onclick = async () => {
    if (active || !draft) return;
    active = true;
    renderDraft();
    try { await api(draft.id, 'draft', { method: 'DELETE' }); }
    catch (error) { active = false; renderDraft(); draftLabel.textContent = error.message; return; }
    active = false;
    draft = null;
    preview.removeAttribute('src'); preview.load();
    info.textContent = ''; retryButton.hidden = true;
    renderDraft();
  };
  startButton.onclick = begin;
  retryButton.onclick = () => { if (draft) finish(draft); };
  document.getElementById('taskVideoSent').onclick = async () => {
    await refresh();
    const list = document.getElementById('videoSentList');
    list.replaceChildren();
    for (const row of rows.filter(row => row.created_by === userId)) {
      const item = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = row.tasks?.title || 'Video instruction';
      const content = document.createElement('div');
      content.className = 'instruction-controls';
      content.textContent = label(row);
      item.append(title, content);
      list.append(item);
    }
    if (!list.children.length) list.textContent = 'Belum ada video yang dikirim.';
    sent.showModal();
  };
  notice.onclick = () => {
    const row = rows.find(row => row.recipient_id === userId &&
      !row.video_instruction_progress?.length && !row.video_instruction_progress?.opened_at);
    if (row) show(row);
  };
  setInterval(() => { refresh().catch(() => {}); saveProgress(); }, 10000);
  window.addEventListener('focus', () => refresh().catch(() => {}));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveProgress();
    else refresh().catch(() => {});
  });

  window.HoHoVideoInstructions = {
    context(id, role, target) {
      if (userId !== id) {
        stopCapture?.();
        if (viewer.open) viewer.close();
        if (recorder.open) recorder.close();
        if (sent.open) sent.close();
        preview.removeAttribute('src');
        rows = []; draft = null; playing = null;
      }
      userId = id;
      recipient = target;
      canSend = ['superuser', 'admin'].includes(role);
      renderDraft();
      refreshCards();
      refresh().catch(() => {});
    },
    mount(node, taskId) {
      node.dataset.instructionTask = taskId;
      const row = rows.find(row => row.task_id === taskId && row.recipient_id === userId);
      controls(node, row);
    },
    async assign(task) {
      if (active) throw new Error('Tunggu rekaman dan upload selesai.');
      if (task.source !== 'assigned') return false;
      if (!draft || draft.recipient !== task.ownerId) return false;
      if (!draft.ready) throw new Error('Selesaikan upload atau lepas video sebelum mengirim task.');
      const { error } = await sb.rpc('assign_task_with_video', { p_video: draft.id, p_client_id: task.id,
        p_title: task.name, p_effort: task.effort, p_date: task.task_date, p_deadline: task.deadlineAt || null });
      if (error) throw error;
      draft = null;
      renderDraft();
      refresh().catch(() => {});
      return true;
    }
  };
})();
