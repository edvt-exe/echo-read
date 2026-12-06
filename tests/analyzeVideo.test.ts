// checks what the video use case sends to the model and what it returns
import { AnalyzeVideoUseCase } from '../src/server/application/usecases/analyzeVideo';
import type { AnalysisRequest, ContentAnalyzer } from '../src/server/application/ports/contentAnalyzer';
import type { VideoDurationFetcher } from '../src/server/application/ports/videoDurationFetcher';
import type { VideoTitleFetcher } from '../src/server/application/ports/videoTitleFetcher';
import { ContentUnavailableError, UpstreamError, ValidationError } from '../src/shared/domain/errors';

const failures: string[] = [];
const check = (ok: boolean, label: string): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures.push(label);
};

const link = 'https://www.youtube.com/watch?v=o4I_hOz_MLw';

// the answer of the model, with a time past the end and a marked text on purpose
const answer = JSON.stringify({
  title: 'A title from the model',
  tldr: ['**one** point'],
  sections: [
    { start: 600, end: 5000, title: 'Later', points: [{ t: 700, text: 'late point' }] },
    { start: 0, end: 600, title: 'First', points: [{ t: 30, text: 'early point' }] },
  ],
  resources: [],
});

// a fake analyzer, it remembers the requests and always gives the same reply
function fakeAnalyzer(text: string) {
  const requests: AnalysisRequest[] = [];
  const analyzer: ContentAnalyzer = {
    analyze: async (request) => {
      requests.push(request);
      return { text, sources: [] };
    },
  };
  return { analyzer, requests };
}

// a fake title fetcher
function fakeTitles(title: string | null): VideoTitleFetcher {
  return { fetchTitle: async () => title };
}

// a fake duration fetcher, it remembers the video it was asked about
function fakeDuration(seconds: number | null) {
  const asked: string[] = [];
  const fetcher: VideoDurationFetcher = {
    fetchDurationSeconds: async (videoId) => {
      asked.push(videoId);
      return seconds;
    },
  };
  return { fetcher, asked };
}

// runs the call and gives back the error it threw, or null
async function getError(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
    return null;
  } catch (error) {
    return error;
  }
}

// a short youtu.be link with a time in it, and a video of 1000 seconds
const good = fakeAnalyzer(answer);
const duration = fakeDuration(1000);
const useCase = new AnalyzeVideoUseCase(good.analyzer, fakeTitles('The real title'), duration.fetcher);
const result = await useCase.execute({ url: 'https://youtu.be/o4I_hOz_MLw?t=30' });

check(good.requests.length === 1, 'the model is asked once');
check(good.requests[0].videoUrl === link, 'the video is sent as the normal youtube link');
check(good.requests[0].responseSchema !== undefined, 'the model is asked for json');
check(good.requests[0].useWebSearch !== true, 'web search is not used');
check(result.videoId === 'o4I_hOz_MLw', 'the video id is returned');
check(duration.asked[0] === 'o4I_hOz_MLw', 'the length is asked for this video');
check(result.notes.title === 'The real title', 'the title comes from youtube');
check(result.videoSource.uri === link && result.videoSource.title === 'The real title', 'the source is the video');
check(result.notes.sections[0].title === 'First', 'the sections are in order');
check(result.notes.sections[1].end === 1000, 'a section end past the video is cut to the real length');
check(result.notes.tldr[0] === 'one point', 'the asterisks are removed');
check(!result.text.includes('*') && !result.text.includes('30'), 'the plain text has no markdown and no times');
check(result.text.includes('early point'), 'the plain text has the points');
check(result.sources.length === 0, 'there are no web sources');
check(good.requests[0].prompt.userPrompt.includes('The video is 16:40 long'), 'the model is told how long the video is');
check(good.requests[0].prompt.userPrompt.includes('like 12:22'), 'the model is asked for minutes and seconds');

// no title and no length from youtube, the notes still come back
const noHelpAnalyzer = fakeAnalyzer(answer);
const noHelp = new AnalyzeVideoUseCase(noHelpAnalyzer.analyzer, fakeTitles(null), fakeDuration(null).fetcher);
const noHelpResult = await noHelp.execute({ url: link });
check(!noHelpAnalyzer.requests[0].prompt.userPrompt.includes('The video is'), 'without a length the model is not told one');
check(noHelpResult.notes.title === 'A title from the model', 'without a youtube title the title of the model stays');
check(noHelpResult.notes.sections[1].end === 5000, 'without a length the biggest time is the limit');

// the model writes the times as minutes and seconds, they become seconds
const clockAnswer = JSON.stringify({
  title: 'x',
  tldr: ['one'],
  sections: [{ start: '0:00', end: '15:19', title: 'All', points: [{ t: '12:22', text: 'a point' }] }],
  resources: [{ t: '5:32', label: 'A radio show' }],
});
const clockResult = await new AnalyzeVideoUseCase(fakeAnalyzer(clockAnswer).analyzer, fakeTitles(null), fakeDuration(919).fetcher).execute({ url: link });
check(clockResult.notes.sections[0].end === 919, 'a time written as 15:19 is 919 seconds');
check(clockResult.notes.sections[0].points[0].t === 742, 'a time written as 12:22 is 742 seconds');
check(clockResult.notes.resources[0].t === 332, 'the time of a resource is read too');

// a link that is not youtube must not reach the model
const other = fakeAnalyzer(answer);
const withOther = new AnalyzeVideoUseCase(other.analyzer, fakeTitles(null), fakeDuration(null).fetcher);
const notYoutube = await getError(() => withOther.execute({ url: 'https://example.com/video' }));
check(notYoutube instanceof ValidationError, 'a link that is not youtube is a validation error');
check(other.requests.length === 0, 'and the model is not asked');

const empty = await getError(() => withOther.execute({ url: '  ' }));
check(empty instanceof ValidationError, 'an empty url is a validation error');

// answers with nothing useful
const notJson = new AnalyzeVideoUseCase(fakeAnalyzer('sorry').analyzer, fakeTitles(null), fakeDuration(null).fetcher);
check((await getError(() => notJson.execute({ url: link }))) instanceof ContentUnavailableError, 'an answer that is not json is content unavailable');

const nothing = JSON.stringify({ title: 'x', tldr: [], sections: [], resources: [] });
const noNotes = new AnalyzeVideoUseCase(fakeAnalyzer(nothing).analyzer, fakeTitles(null), fakeDuration(null).fetcher);
check((await getError(() => noNotes.execute({ url: link }))) instanceof ContentUnavailableError, 'notes with nothing inside are content unavailable');

// gemini answers 403 for a video it cannot open, the user gets a clear message
const forbidden: ContentAnalyzer = {
  analyze: async () => {
    throw new UpstreamError('The caller does not have permission', 403);
  },
};
const noAccess = await getError(() => new AnalyzeVideoUseCase(forbidden, fakeTitles(null), fakeDuration(null).fetcher).execute({ url: link }));
check(noAccess instanceof ContentUnavailableError, 'a 403 from gemini is content unavailable');
check(noAccess instanceof Error && noAccess.message.startsWith('This video cannot be analyzed'), 'the message says the video cannot be analyzed');

// any other upstream error is not hidden
const broken: ContentAnalyzer = {
  analyze: async () => {
    throw new UpstreamError('server error', 500);
  },
};
const serverError = await getError(() => new AnalyzeVideoUseCase(broken, fakeTitles(null), fakeDuration(null).fetcher).execute({ url: link }));
check(serverError instanceof UpstreamError, 'other upstream errors are not changed');

console.log(failures.length === 0 ? '\nDONE all passed' : `\nDONE ${failures.length} failed`);
process.exit(failures.length === 0 ? 0 : 1);
