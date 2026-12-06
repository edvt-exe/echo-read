import { ContentUnavailableError, UpstreamError, ValidationError } from '../../../shared/domain/errors';
import { groundingSourceOf } from '../../../shared/domain/groundingSource';
import { notesToPlainText } from '../../../shared/domain/videoNotesText';
import type { VideoAnalysis } from '../../domain/contentDocument';
import { videoContentPrompt } from '../../domain/prompts';
import { VIDEO_NOTES_RESPONSE_SCHEMA, parseVideoNotes } from '../../domain/videoNotesSchema';
import { cleanVideoNotes } from '../../domain/videoNotesValidation';
import { extractYoutubeVideoId, normalizeYoutubeUrl } from '../../domain/youtubeUrl';
import type { ContentAnalyzer } from '../ports/contentAnalyzer';
import type { VideoDurationFetcher } from '../ports/videoDurationFetcher';
import type { VideoTitleFetcher } from '../ports/videoTitleFetcher';

export interface AnalyzeVideoCommand {
  url: string;
}

const UNAVAILABLE_MESSAGE =
  'This video cannot be analyzed. Only public YouTube videos can be analyzed, not private, unlisted or removed ones.';

/**
 * write notes with times from a youtube video.
 * the model gets the video itself, not what the web says about it.
 */
export class AnalyzeVideoUseCase {
  constructor(
    private readonly analyzer: ContentAnalyzer,
    private readonly titleFetcher: VideoTitleFetcher,
    private readonly durationFetcher: VideoDurationFetcher,
  ) {}

  async execute({ url }: AnalyzeVideoCommand): Promise<VideoAnalysis> {
    if (!url?.trim()) throw new ValidationError('URL is required');

    // throws a validation error when the link is not a youtube video
    const videoUrl = normalizeYoutubeUrl(url);
    const videoId = extractYoutubeVideoId(videoUrl);

    // the real length of the video, the model is told it and the times are checked against it
    const duration = await this.durationFetcher.fetchDurationSeconds(videoId);

    let text: string;
    try {
      ({ text } = await this.analyzer.analyze({
        prompt: videoContentPrompt(duration),
        videoUrl,
        responseSchema: VIDEO_NOTES_RESPONSE_SCHEMA,
      }));
    } catch (error) {
      // gemini answers 403 when it cannot open the video, for example a private one
      if (error instanceof UpstreamError && error.status === 403) {
        throw new ContentUnavailableError(UNAVAILABLE_MESSAGE);
      }
      throw error;
    }

    const answer = parseVideoNotes(text);
    if (!answer) {
      throw new ContentUnavailableError(UNAVAILABLE_MESSAGE);
    }

    const notes = cleanVideoNotes(answer, duration);

    if (notes.sections.length === 0 && notes.tldr.length === 0) {
      throw new ContentUnavailableError(UNAVAILABLE_MESSAGE);
    }

    // the title comes from youtube, the model does not know it
    const title = await this.titleFetcher.fetchTitle(videoUrl);
    if (title) {
      notes.title = title;
    }

    return {
      text: notesToPlainText(notes),
      sources: [],
      videoSource: groundingSourceOf(videoUrl, notes.title),
      notes,
      videoId,
    };
  }
}
