/**
 * @BitSubHandler exists to facilitate streaming of segmented PGS tracks.
 *
 * The expectation is that a proxy WebVTT subtitle <track> of kind "captions"
 * is added to the <video> element that has the following structure:

 ```
 <track
   default
   kind="captions"
   src="proxy_en_pgs.vtt"
   label="English (PGS)"
   srclang="en" />
 ```

 ```
 WEBVTT

 PGS:/stream/en_pgs.csv
 00:00:00.000 --> 00:00:00.001
 ```

 * It is required that the `id` of the first cue start with "PGS:" and end in
 * a relative path to a CSV of the segments.
 *
 * A sample entry of the CSV would look like the below example where the
 * columns are; relative path to segmented PGS file, start time, and end time.

 ```
 stream_s0_00000.sup,0.000000,36.224000
 ```

 * @BitSubHandler can be imported and used on a <video id="video"> like so:

 ```
 import BitSubHandler from "bitsub_handler.js";

 const video = document.getElementById("video");
 video.bitSubHandler = new BitSubHandler(video);
 ```
 */

import { PgsRenderer } from './index'

class BitSubHandler {
  constructor(video) {
    this.video = video
    this.renderer = null
    this.playlistUrl = null
    this.selectedTrackIndex = null
    this.segments = []
    this.animationFrame = null
    this.init()
  }

  async init() {
    await this.updatePlaylistUrl()
    this.video.textTracks.addEventListener('change', this.updatePlaylistUrl)
  }

  waitForTrack(trackElement, textTrack) {
    if (trackElement.readyState === HTMLTrackElement.LOADED || textTrack.cues.length) {
      return Promise.resolve()
    }

    return new Promise((resolve, reject) => {
      trackElement.addEventListener('load', resolve)
      trackElement.addEventListener('error', reject)
    })
  }

  updatePlaylistUrl = async (_event) => {
    const showingTracks = Array.from(this.video.textTracks).map((track, trackIndex) => {
      const isShowingCaption = track.kind === 'captions' && track.mode === 'showing'
      if (!isShowingCaption) return
      const textTrack = this.video.textTracks[trackIndex]
      const trackElement = this.video.querySelectorAll('track')[trackIndex]
      return this.waitForTrack(trackElement, textTrack)
    })

    await Promise.all(showingTracks)

    const trackIndex = Array.from(this.video.textTracks).findIndex((track) => {
      const isShowingCaption = track.kind === 'captions' && track.mode === 'showing'
      const isBitSub = isShowingCaption && track.cues.length && !!track.cues[0].id?.match(/^PGS:/)
      return isBitSub
    })

    if (this.selectedTrackIndex === trackIndex) return
    this.selectedTrackIndex = trackIndex

    if (trackIndex < 0) return this.dispose()

    const textTrack = this.video.textTracks[trackIndex]
    const trackElement = this.video.querySelectorAll('track')[trackIndex]
    const trackSrc = trackElement.src
    await this.waitForTrack(trackElement, textTrack)
    const trackPlaylistPath = textTrack.cues[0].id.replace(/^PGS:/, '')
    const playlistUrl = new URL(trackPlaylistPath, trackSrc).href

    await this.loadPlaylist(playlistUrl)
  }

  async loadTrack() {
    this.currentSegment = this.findCurrentSegment()
    await this.bufferAheadOfSegmentIndex(this.currentSegment.index)

    this.initRenderer()
  }

  dispose() {
    if (this.renderer) {
      this.renderer.subContent = new Uint8Array()
      this.renderer.state.frameCache.clear()
      this.renderer.state.pendingRenders.clear()
      this.renderer.lastRenderedData = null
      this.renderer.webgpuRenderer?.clear()
      this.renderer.webgl2Renderer?.clear()
      this.renderer.ctx?.clearRect(0, 0, this.renderer.canvas.width, this.renderer.canvas.height)
      this.renderer.canvas.style.display = 'none'
    }
    this.playlistUrl = null
    this.segments = []
    this.currentSegment = null
    this.animationFrame = null
  }

  initRenderer() {
    if (!this.renderer) {
      this.renderer = new PgsRenderer({
        video: this.video,
        subContent: this.currentSegment.buffer,
        onEvent: async (event) => {
          switch (event.type) {
            case 'loaded': {
              this.renderer.canvas.style.zIndex = null
              break
            }
          }
        }
      })
    }

    this.renderer.subContent = this.currentSegment.buffer
    this.animationFrame = requestAnimationFrame(this.render)
    if (this.renderer?.canvas) this.renderer.canvas.style.display = 'block'
  }

  render = async () => {
    if (!this.animationFrame) return
    if (!this.video.seeking && !this.video.paused) {
      const foundCue = this.findCurrentSegment()
      if (foundCue !== this.currentSegment) {
        this.currentSegment = foundCue
        await this.bufferAheadOfSegmentIndex(this.currentSegment.index)
        this.renderer.state.frameCache.clear()
        this.renderer.state.pendingRenders.clear()
        await this.loadSegment(this.currentSegment)
      }
    }
    this.animationFrame = requestAnimationFrame(this.render)
  }

  findCurrentSegment() {
    const currentTime = this.video.currentTime
    if (this.currentSegment && currentTime >= this.currentSegment.start && currentTime <= this.currentSegment.end)
      return this.currentSegment

    return (
      this.segments.findLast(({ start }) => {
        return currentTime >= start
      }) || this.currentSegment
    )
  }

  async loadPlaylist(playlistUrl) {
    const newTrack = playlistUrl !== this.playlistUrl
    if (newTrack) this.dispose()
    this.playlistUrl = playlistUrl

    const playlistResponse = await fetch(this.playlistUrl)
    const playlist = await playlistResponse.text()
    this.segments = playlist
      .trim()
      .split(/\r?\n+/)
      .map((entry, index) => {
        const [path, start, end] = entry.split(/,\s*/)
        return {
          index,
          src: new URL(path, this.playlistUrl).href,
          start: parseFloat(start),
          end: parseFloat(end)
        }
      })

    if (newTrack) await this.loadTrack()
  }

  async bufferAheadOfSegmentIndex(index) {
    const SEGMENT_BUFFER_LIMIT = 2

    if (this.segments[this.segments.length - 1].end < this.video.duration) {
      await this.loadPlaylist(this.playlistUrl)
    }

    const cues = this.segments.filter((cue, i) => {
      return i >= index && i <= index + SEGMENT_BUFFER_LIMIT
    })
    await Promise.all(cues.map(this.bufferSegment))
  }

  async bufferSegment(cue) {
    if (cue.buffer) return cue
    const response = await fetch(cue.src)
    const segmentBuffer = await response.arrayBuffer()
    cue.buffer = new Uint8Array(segmentBuffer)
    return cue
  }

  async loadSegment(cue) {
    this.renderer.subContent = cue.buffer
    await this.renderer.loadSubtitles()
  }
}

export default BitSubHandler
