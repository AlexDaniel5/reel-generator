# Subtitles

[← Back to the README](../README.md)

Every time a reel renders, the exact stretch of sound it contains is transcribed
(plus two seconds on either side, so words at the edges are heard whole). The
subtitles therefore stay in time after a clip is trimmed or moved, and every kind of
video gets them, including gameplay and live clips.

- **1-5 words at a time**, broken where a reader would: at sentence ends and pauses,
  and never right after a word like "the" or in the middle of a name. A caption
  appears as its first word is spoken.
- **The spoken word is highlighted**, and goes dark again when the speaker pauses.
- **Styles:** `classic`, `bold` (condensed capitals), `highlight` (a box behind the
  word) and `minimal` (plain phrases); `none` ("Off" in the UI) leaves subtitles out,
  and then nothing is transcribed.
- **Adjustments**, for the next clips under "Adjust & preview" and for a finished clip
  under "Edit": highlight colour, size, position, and highlighted words or plain
  phrases. The preview is the first seconds of the clip from the real renderer.
- **Colours follow the background:** dark text on a light `VIDEO_BAND_COLOR`, light
  text on a dark one, and outlined light text over the picture.
- **Position:** near the bottom by default, clear of the buttons and text TikTok, Reels
  and Shorts put on top. With `VIDEO_FRAMING=fit` that is below the video, except for
  portrait and square ones, which leave no room there.
- **Transcribed once:** the words are kept beside the video (`source.mp4.speech.json`),
  so another style or a tighter cut renders without listening again.
- **Names and missed words** are corrected only on evidence. Subtitles that somebody
  made for the video (uploaded to YouTube, or a track inside the file) are used if they
  agree with what is clearly heard, and then only where the recognizer was unsure, heard
  nothing, or heard something that sounds the same. A name in the title or description
  corrects one that sounds exactly like it: "John Ham" becomes "Jon Hamm".
- **Speech that can't be made out** isn't guessed at. The finished reel says where a voice was heard
  without words.
- **Words to check:** each reel is listened to twice, the second time with the noise taken
  out. Words that came out differently, that the recognizer was unsure of, or that were
  said while somebody else spoke are marked under "Edit", next to where speech is very
  fast. On three test sets this found 42 to 75 % of the mistakes, and some 40 % of the
  marked words were right after all. So it says where to look first, not what is correct.
- **Correcting words:** any word can be changed there, removed, or typed in where only a
  voice was heard. Corrections keep the word's timing, apply without listening again, and
  survive another style or cut.
- **Speakers** are told apart by voice, and never share a caption.
- **Clips are cut between words.** If the end would go through a word, the reel ends just
  after it (0.9 s later at most), and likewise for the start. The times in the editor stay
  as they were entered, and the reel says so if the difference can be noticed. Not with
  subtitles off, as nothing is listened to then.
- **Captions already in the picture:** there is only ever one set to see. If the video's
  own can be read in the finished reel, they stay and none are added. If they are too
  small, cut off, behind the app's buttons, incomplete or wrong, they are taken out and
  replaced. "Existing" (Auto, Keep, Replace) decides otherwise for one reel. Only the
  letters are removed: a see-through plate behind them is undone, and what the letters hid
  comes from other frames where nothing moves, or from right beside them. Large, heavy
  letters over fine detail still leave a soft patch, and so does an opaque plate.
- **If transcription fails,** the words from the analysis are used; without those the
  reel fails with a message and can be retried.

Limits: English only with `local`. When people talk over each other, only the clearest
voice is transcribed, and those words are marked to be checked. Uncommon names and badly recorded words can be misheard if neither
subtitles nor the title or description have them, and swearing is written as spoken.
Captions in the picture are recognized in English, by comparing them with what is said.
