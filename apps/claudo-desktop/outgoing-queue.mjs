export class OutgoingQueue {
  #queues = new Map();
  #reserved = new Set();
  #edits = new Map();
  #size = 0;

  get size() { return this.#size; }
  first(id) { return this.#queues.get(id)?.[0]; }
  ready(id) {
    const first = this.first(id);
    return first && !this.isEditing(id, first.id) ? first : undefined;
  }
  isEditing(id, messageId) { return this.#edits.get(id)?.message.id === messageId; }
  hasAttachment(id) { return this.#reserved.has(id); }

  add(id, message) {
    const queue = this.#queues.get(id) ?? [];
    if (queue.length >= 10 || this.#size >= 30) throw new Error('Очередь заполнена. Дождитесь отправки или уберите сообщение.');
    if (message.attachmentIds.some((file) => this.#reserved.has(file))) throw new Error('Вложение уже используется в очереди.');
    queue.push(message);
    this.#queues.set(id, queue);
    this.#size++;
    for (const file of message.attachmentIds) this.#reserved.add(file);
  }

  beginEdit(id, messageId, token) {
    const message = this.#queues.get(id)?.find((item) => item.id === messageId);
    if (!message || typeof message.text !== 'string' || message.skill || this.#edits.has(id)) return;
    this.#edits.set(id, { message, token });
    return message.text;
  }

  editing(id, token) {
    const edit = this.#edits.get(id);
    return edit && edit.token === token ? edit.message : undefined;
  }

  finishEdit(id, token, update) {
    const message = this.editing(id, token);
    if (!message) return false;
    if (update) {
      message.text = update.text;
      message.preview = update.preview;
    }
    this.#edits.delete(id);
    return true;
  }

  abandonEdit(id, token) {
    const message = this.editing(id, token);
    if (!message) return false;
    message.error ||= 'Редактирование прервалось. Проверьте текст перед отправкой.';
    this.#edits.delete(id);
    return true;
  }

  abandonEdits() {
    for (const [id, { token }] of this.#edits) this.abandonEdit(id, token);
  }

  prioritize(id, messageId) {
    if (this.isEditing(id, messageId)) return false;
    const queue = this.#queues.get(id);
    const index = queue?.findIndex((item) => item.id === messageId) ?? -1;
    if (index < 0) return false;
    const [item] = queue.splice(index, 1);
    queue.unshift(item);
    return true;
  }

  remove(id, messageId) {
    if (this.isEditing(id, messageId)) return;
    const queue = this.#queues.get(id);
    const index = queue?.findIndex((item) => item.id === messageId) ?? -1;
    if (index < 0) return undefined;
    const [item] = queue.splice(index, 1);
    if (!queue.length) this.#queues.delete(id);
    this.#size--;
    for (const file of item.attachmentIds) this.#reserved.delete(file);
    return item;
  }

  snapshot() {
    return Object.fromEntries([...this.#queues].map(([id, items]) => [
      id, items.map(({ id: messageId, preview, error, text, skill }) => ({ id: messageId, preview, error,
        editable: typeof text === 'string' && !skill, editing: this.isEditing(id, messageId) })),
    ]));
  }
}
