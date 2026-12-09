import {
  BlobSource,
  VideoSampleSink,
  Input,
  ALL_FORMATS,
  registerDecoder,
  type VideoSample,
  type WrappedCanvas,
} from 'mediabunny';

import { CPUAlphaVideoDecoder } from './alpha-video-decoder';

// Mediabunny's alpha handling is fast in Chrome, so this is only needed for Firefox
if (!('drawElementImage' in CanvasRenderingContext2D.prototype))
  registerDecoder(CPUAlphaVideoDecoder);

interface VideoData {
  width: number;
  height: number;
  /** Duration of the file, in ms */
  duration: number;
}

export class VideoFrameDecoder {
  #input!: Input;
  ready: Promise<void>;
  #sampleSink?: VideoSampleSink;
  #canvasPool: HTMLCanvasElement[] = [];
  #nextCanvasIndex = 0;
  #videoData?: VideoData;
  #iterator?: AsyncGenerator<VideoSample, void, unknown>;
  #nowNext: [WrappedCanvas | null, WrappedCanvas | null] = [null, null];

  constructor(file: Blob) {
    this.#input = new Input({
      source: new BlobSource(file),
      formats: ALL_FORMATS,
    });

    this.ready = (async () => {
      const track = await this.#input.getPrimaryVideoTrack();

      this.#videoData = {
        width: track?.displayWidth || 0,
        height: track?.displayHeight || 0,
        duration: (await this.#input.computeDuration()) * 1000,
      };
      // CanvasSink.canvases() is an async generator, so calling return() on it while a next() is pending only
      // takes effect once that next() resolves. When scrubbing, that leaves a decoder running for every abandoned
      // seek. VideoSampleSink.samples() returns an iterator whose return() stops decoding immediately.
      this.#sampleSink = new VideoSampleSink(track!);
      this.#canvasPool = Array.from({ length: 2 }, () => {
        const canvas = document.createElement('canvas');
        canvas.width = this.#videoData!.width;
        canvas.height = this.#videoData!.height;
        return canvas;
      });
    })();
  }

  #toWrappedCanvas(sample: VideoSample | undefined | void): WrappedCanvas | null {
    if (!sample) return null;

    try {
      const canvas = this.#canvasPool[this.#nextCanvasIndex];
      this.#nextCanvasIndex = (this.#nextCanvasIndex + 1) % this.#canvasPool.length;
      const ctx = canvas.getContext('2d')!;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      sample.drawWithFit(ctx, { fit: 'fill' });
      return { canvas, timestamp: sample.timestamp, duration: sample.duration };
    } finally {
      sample.close();
    }
  }

  #nextFrame(iterator: AsyncGenerator<VideoSample, void, unknown>) {
    return iterator.next().then(({ value }) => this.#toWrappedCanvas(value));
  }

  get videoData(): VideoData | undefined {
    return this.#videoData;
  }

  #getSampleController: AbortController | null = null;
  #fetchForwardPromise: Promise<void> | null = null;

  async getFrameAt(time: number): Promise<WrappedCanvas | null> {
    const frameTime = time / 1000;

    if (this.#getSampleController) {
      this.#getSampleController.abort();
    }
    this.#getSampleController = new AbortController();
    const signal = this.#getSampleController.signal;

    await this.ready;
    await this.#fetchForwardPromise;
    signal?.throwIfAborted();

    if (this.#iterator) {
      // Try to optimise by decoding forward if possible

      // Requested frame is same as current frame?
      if (
        this.#nowNext[0] &&
        frameTime >= this.#nowNext[0].timestamp &&
        frameTime < this.#nowNext[0].timestamp + this.#nowNext[0].duration
      ) {
        return this.#nowNext[0];
      }

      // Current frame is the last frame, and the requested frame is beyond it?
      if (
        this.#nowNext[0] &&
        !this.#nowNext[1] &&
        frameTime >= this.#nowNext[0].timestamp
      ) {
        return this.#nowNext[0];
      }

      // Requested frame is next frame?
      if (
        this.#nowNext[1] &&
        frameTime >= this.#nowNext[1].timestamp &&
        frameTime < this.#nowNext[1].timestamp + this.#nowNext[1].duration
      ) {
        // Request next frame and shift the stored frames
        this.#fetchForwardPromise = (async () => {
          const nextFrame = await this.#nextFrame(this.#iterator!);
          this.#nowNext[0] = this.#nowNext[1];
          this.#nowNext[1] = nextFrame;
        })();

        return this.#nowNext[1];
      }

      // Nah, we have to seek
      this.#iterator.return();
    }

    const iterator = this.#sampleSink!.samples(frameTime);
    this.#iterator = iterator;
    this.#nowNext = [null, null];
    const frame = await this.#nextFrame(iterator);
    signal?.throwIfAborted();

    this.#nowNext[0] = frame;

    this.#fetchForwardPromise = (async () => {
      for (let i = 1; i < 2; i++) {
        this.#nowNext[i] = await this.#nextFrame(iterator);
      }
    })();

    return frame;
  }
}
