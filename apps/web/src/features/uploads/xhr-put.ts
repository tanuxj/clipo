export class TransferError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly aborted = false,
  ) {
    super(message);
    this.name = 'TransferError';
  }
}

/**
 * PUTs a Blob straight to storage using XHR, because fetch cannot report upload progress.
 * `onProgress` receives real bytes sent so far for this request.
 */
export function xhrPut(
  url: string,
  body: Blob,
  headers: Record<string, string>,
  onProgress: (loaded: number) => void,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new TransferError('Upload cancelled', 0, true));

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(body.size);
        resolve();
      } else {
        reject(new TransferError(`Storage rejected the upload (HTTP ${xhr.status})`, xhr.status));
      }
    };
    xhr.onerror = () => reject(new TransferError('Network error while uploading', 0));
    xhr.ontimeout = () => reject(new TransferError('The upload timed out', 0));
    xhr.onabort = () => reject(new TransferError('Upload cancelled', 0, true));

    const onAbort = () => xhr.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    xhr.onloadend = () => signal.removeEventListener('abort', onAbort);

    xhr.send(body);
  });
}
