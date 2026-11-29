import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createChatProofHarness } from './f322-chat-proof-harness.mjs';
import { origin } from './fixtures/f322-chat-real-page-build.mjs';

async function openAnnotation(page) {
  const paragraph = page.locator('[data-message-id="reading-cat"] p').filter({ hasText: '第7段' }).last();
  await paragraph.scrollIntoViewIfNeeded();
  await paragraph.evaluate((node) => {
    const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT).nextNode();
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, Math.min(text.length, 12));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await page.getByTestId('message-selection-add-to-chat').click();
  return page.getByTestId('context-annotation-editor');
}

async function waitForValue(locator, expected) {
  const field = await locator.elementHandle();
  try {
    await locator
      .page()
      .waitForFunction(({ field, expected }) => field.value === expected, { field, expected }, { timeout: 7000 });
  } finally {
    await field.dispose();
  }
}

async function waitForRecording(page) {
  const status = page.getByTestId('voice-input-status');
  await status.getByRole('status').filter({ hasText: '正在听写' }).waitFor();
  await status.getByText('0:01', { exact: true }).waitFor();
}

export async function runVoiceDictationJourney(browser, built, evidenceDir) {
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
  const context = await browser.newContext();
  // Real MediaRecorder and native edit history. The audio source and ASR
  // response are deterministic so this journey needs neither a microphone nor a model.
  await context.addInitScript(() => {
    window.voiceProofInputs = [];
    navigator.mediaDevices.getUserMedia = async ({ audio: selection }) => {
      window.voiceProofInputs.push(selection);
      const audio = new AudioContext();
      await audio.resume();
      const tone = audio.createOscillator();
      const destination = audio.createMediaStreamDestination();
      tone.connect(destination);
      tone.start();
      const track = destination.stream.getAudioTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => {
        stop();
        tone.stop();
        void audio.close();
      };
      return destination.stream;
    };
    navigator.mediaDevices.enumerateDevices = async () => [
      { deviceId: 'proof-mic', kind: 'audioinput', label: 'Proof Microphone' },
    ];
  });

  const uploads = [];
  const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  const harness = createChatProofHarness(context, built, evidenceDir, [], (api) => {
    const respond = api.respond;
    api.respond = (request, url) => {
      if (url.pathname === '/api/services/endpoints') {
        return json({ endpoints: { 'whisper-stt': origin + '/api', 'llm-postprocess': origin + '/api' } });
      }
      if (url.pathname === '/api/v1/audio/transcriptions') {
        uploads.push(request.postDataBuffer());
        return json({ text: uploads.length === 6 ? 'new words' : '猫咖' });
      }
      if (url.pathname === '/api/v1/text/refine') return json(request.postDataJSON());
      return respond(request, url);
    };
  });

  const proofs = [];
  try {
    const chat = await harness.openProof({ surface: true });
    proofs.push(chat);
    const { page, api } = chat;
    const composer = page.locator('[data-guide-id="chat.input"] textarea');
    const draft = await composer.inputValue();
    const editor = await openAnnotation(page);
    const comment = editor.getByTestId('context-annotation-comment');
    await comment.fill('开头结尾');
    await comment.evaluate((field) => field.setSelectionRange(2, 2));
    const annotationBefore = await editor.boundingBox();
    await page.keyboard.press('Alt+v');
    await waitForRecording(page);
    assert.equal(await page.getByTestId('voice-input-status').count(), 1);
    assert.equal(await editor.getByTestId('voice-input-status').count(), 0);
    assert.equal(
      (await editor.boundingBox()).height,
      annotationBefore.height,
      'dictation leaves the comment layout stable',
    );
    assert.equal(await comment.getAttribute('data-voice-input-active'), '');
    if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, 'annotation-recording.png') });
    await composer.click();
    assert.equal(
      await page.getByTestId('chat-input-composer-row').getByRole('button', { name: '语音输入' }).isDisabled(),
      true,
    );
    assert.equal(await composer.evaluate((field) => document.activeElement === field), true);
    assert.equal(await editor.getByTestId('context-annotation-save').isDisabled(), true);
    await page.keyboard.press('Alt+v');
    await waitForValue(comment, '开头猫咖结尾');
    assert.equal(await page.getByText('无法插入转写文字', { exact: true }).count(), 0);
    assert.equal(await composer.inputValue(), draft);
    assert.equal(
      await composer.evaluate((field) => document.activeElement === field),
      true,
      'focus stays where the user moved it',
    );

    const undo = process.platform === 'darwin' ? 'Meta+z' : 'Control+z';
    await comment.press(undo);
    assert.equal(await comment.inputValue(), '开头结尾', 'browser undo removes only the dictated text');
    await comment.evaluate((field) => {
      field.focus();
      field.setSelectionRange(1, 2);
    });
    await editor.getByRole('button', { name: '选择麦克风' }).click();
    await page.getByRole('button', { name: 'Proof Microphone' }).click();
    await editor.getByRole('button', { name: '语音输入' }).click();
    await waitForRecording(page);
    await editor.getByRole('button', { name: '停止录音' }).click();
    await waitForValue(comment, '开头猫咖结尾');
    assert.equal(
      await comment.evaluate((field) => document.activeElement === field),
      true,
      'the mic button returns focus to the comment',
    );
    assert.deepEqual(await page.evaluate(() => window.voiceProofInputs), [true, { deviceId: { exact: 'proof-mic' } }]);
    if (evidenceDir) await page.screenshot({ path: path.join(evidenceDir, 'annotation-dictation.png') });
    await editor.getByTestId('context-annotation-save').click();
    await page.getByTestId('context-annotations-summary').waitFor();

    const settings = await harness.openProof({ voiceSettings: true, width: 390, base: 'dark' });
    proofs.push(settings);
    const change = settings.page.getByRole('button', { name: '更改语音输入快捷键' });
    assert.equal(await change.locator('kbd').innerText(), '⌥V');
    await change.click();
    await settings.page.keyboard.press('Control+r');
    await settings.page.getByRole('alert').filter({ hasText: '这个组合已被' }).waitFor();
    await settings.page.keyboard.press('Alt+Shift+y');
    assert.equal(await change.locator('kbd').innerText(), '⌥⇧Y');
    await settings.page.reload();
    await change.waitFor();
    assert.equal(await change.locator('kbd').innerText(), '⌥⇧Y', 'shortcut survives reload');
    if (evidenceDir) await settings.page.screenshot({ path: path.join(evidenceDir, 'voice-shortcut-settings.png') });

    const generic = settings.page.getByPlaceholder('误识别词');
    await generic.fill('前后');
    await generic.evaluate((field) => field.setSelectionRange(1, 1));
    await settings.page.keyboard.press('Alt+v');
    assert.deepEqual(await settings.page.evaluate(() => window.voiceProofInputs), []);
    await generic.fill('前后');
    await generic.evaluate((field) => field.setSelectionRange(1, 1));
    await settings.page.keyboard.press('Alt+Shift+y');
    await waitForRecording(settings.page);
    await settings.page.getByTestId('voice-input-status').getByText('⌥⇧Y 结束').waitFor();
    await settings.page.keyboard.press('Alt+Shift+y');
    await waitForValue(generic, '前猫咖后');

    await settings.page.getByRole('button', { name: '恢复默认快捷键' }).click();
    assert.equal(await change.locator('kbd').innerText(), '⌥V');
    await change.focus();
    await settings.page.keyboard.press('Alt+v');
    await settings.page.getByText('请先把光标放进文字输入框', { exact: true }).waitFor();

    // CodeMirror may unmount the line that owned the caret at the start of a recording.
    const filePage = settings.page;
    const file = filePage.locator('.cm-content[contenteditable="true"]');
    const secondLine = file.getByText('第二行用来验证长文件听写。', { exact: true });
    await secondLine.click();
    await filePage.keyboard.press('Home');
    await filePage.keyboard.press('Alt+v');
    await waitForRecording(filePage);
    await filePage.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
    await filePage.keyboard.insertText('前言\n');
    await file.getByText('前言', { exact: true }).waitFor();
    await filePage.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End');
    await file.getByText('长文件末尾。', { exact: true }).waitFor();
    await secondLine.waitFor({ state: 'detached' });
    await generic.focus();
    const fileDraftKey = 'cat-cafe:file-edit-draft:["owner-proof","voice-proof","voice-proof.md"]';
    const beforeStop = await filePage.evaluate((key) => localStorage.getItem(key), fileDraftKey);
    await filePage.keyboard.press('Alt+v');
    const savedDraft = await filePage.waitForFunction(
      ({ key, before }) => {
        const current = localStorage.getItem(key);
        return current !== before && current;
      },
      { key: fileDraftKey, before: beforeStop },
    );
    const lines = JSON.parse(await savedDraft.jsonValue()).text.split('\n');
    await savedDraft.dispose();
    assert.equal(lines[0], '前言');
    assert.equal(
      lines[2],
      '猫咖第二行用来验证长文件听写。',
      'dictation follows the starting position across document edits and viewport changes',
    );
    assert.equal(lines.at(-1), '长文件末尾。');
    assert.equal(await generic.evaluate((field) => document.activeElement === field), true);
    await file.press(undo);
    await filePage.waitForFunction((key) => {
      const lines = JSON.parse(localStorage.getItem(key)).text.split('\n');
      return lines[0] === '前言' && lines[2] === '第二行用来验证长文件听写。';
    }, fileDraftKey);

    // A browser-editable document can also lose its DOM anchor without closing.
    await filePage.evaluate(() => {
      const editor = document.createElement('div');
      editor.contentEditable = 'true';
      editor.dataset.testid = 'replaced-editable-dom';
      const phrase = document.createElement('p');
      phrase.textContent = '原有文字';
      editor.append(phrase);
      document.body.append(editor);
      editor.focus();
      document.getSelection().collapse(phrase.firstChild, 2);
    });
    const replacedEditor = filePage.getByTestId('replaced-editable-dom');
    await filePage.keyboard.press('Alt+v');
    await waitForRecording(filePage);
    await replacedEditor.evaluate((editor) => {
      editor.textContent = '换了内部节点';
    });
    await filePage.keyboard.press('Alt+v');
    const retained = filePage.getByRole('alert').filter({ hasText: '无法插入转写文字' });
    await retained.getByText('猫咖', { exact: true }).waitFor();
    assert.equal(await replacedEditor.innerText(), '换了内部节点');

    // The existing composer still inserts and submits the combined draft.
    // Load its saved device and restored shortcut from the same browser storage.
    await page.reload();
    await waitForValue(composer, draft);
    await composer.fill('Keep draft');
    await composer.evaluate((field) => field.setSelectionRange(4, 4));
    await page.keyboard.press('Alt+v');
    await waitForRecording(page);
    await page.keyboard.press('Alt+v');
    await waitForValue(composer, 'Keep new words draft');
    await Promise.all([
      page.waitForResponse(
        (response) => response.url().endsWith('/api/messages') && response.request().method() === 'POST',
      ),
      composer.press('Enter'),
    ]);
    assert.equal(api.sent.at(-1)?.content, 'Keep new words draft');
    assert.equal(uploads.length, 6);
    assert(uploads.every((upload) => upload?.includes('initial_prompt') && upload.includes('TypeScript')));
    if (evidenceDir) {
      await writeFile(
        path.join(evidenceDir, 'receipt.json'),
        JSON.stringify(
          {
            annotationShortcut: true,
            annotationButton: true,
            focusMovedDuringRecording: true,
            nativeUndo: true,
            savedDevice: 'proof-mic',
            shortcutConflictReloadAndReset: true,
            genericTextInput: true,
            editableWorkspaceFile: true,
            virtualizedFileKeepsCaret: true,
            replacedEditablePreservesTranscript: true,
            sentComposerDraft: true,
            transcriptions: uploads.length,
          },
          null,
          2,
        ),
      );
    }
  } catch (error) {
    if (proofs[0] && evidenceDir) await harness.captureFailure(proofs[0].page, 'voice-dictation', error);
    throw error;
  } finally {
    try {
      for (const proof of proofs) await harness.closeProof(proof);
    } finally {
      await context.close();
    }
  }
}
