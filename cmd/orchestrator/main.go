// Command orchestrator watches the ZuidWest Update feed and posts new articles to X.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/oszuidwest/zw-xposter/internal/article"
	"github.com/oszuidwest/zw-xposter/internal/config"
	"github.com/oszuidwest/zw-xposter/internal/dedupe"
	"github.com/oszuidwest/zw-xposter/internal/feed"
	"github.com/oszuidwest/zw-xposter/internal/notify"
	"github.com/oszuidwest/zw-xposter/internal/poster"
	"github.com/oszuidwest/zw-xposter/internal/safehttp"
	"github.com/oszuidwest/zw-xposter/internal/state"
	operational "github.com/oszuidwest/zw-xposter/internal/status"
)

// Build metadata, set via -ldflags.
var (
	Version   = "dev"
	Commit    = "unknown"
	BuildTime = "unknown"
)

const (
	maxTitleRunes    = 280 - 24 // X counts every link as 23 characters, plus the separating space.
	retryInitial     = 2 * time.Minute
	retryMaximum     = 30 * time.Minute
	uncertainMinimum = 5 * time.Minute
	// Report an article still not complete on X this long after it became due.
	unfinishedAlertAfter = time.Hour
	// Check this much X history beyond MAX_AGE.
	recentMargin          = 24 * time.Hour
	alertCheckInterval    = time.Minute
	operationalTimeout    = 10 * time.Second
	serverShutdownTimeout = 5 * time.Second
	// Must match container/healthcheck.mjs.
	statusAddr = "127.0.0.1:8080"

	// One key per outage: a logged-out poster also stalls every poll that needs X.
	operationalKey = "orchestrator:operational"
)

type options struct {
	once   bool
	seed   bool
	replay string
}

type app struct {
	cfg                 *config.Config
	store               *state.Store
	http                *http.Client
	poster              *poster.Client
	now                 func() time.Time
	status              *operational.Tracker
	alerts              *notify.Service
	startedAt           time.Time
	posterNotReadySince time.Time
	// GUIDs reported as unfinished in this run; only the poll goroutine uses it.
	unfinished map[string]bool
}

type pollState struct {
	now          time.Time
	lookback     time.Duration
	recent       []poster.Post
	recentLoaded bool
	attempted    bool
}

func main() {
	once := flag.Bool("once", false, "run a single poll and exit")
	seed := flag.Bool("seed", false, "initialize missing state with the current feed")
	replay := flag.String("replay", "", "reset one stored GUID for a duplicate-checked retry")
	flag.Parse()

	slog.Info("starting orchestrator", "version", Version, "commit", Commit, "build_time", BuildTime)

	if err := run(options{once: *once, seed: *seed, replay: *replay}, nil); err != nil {
		slog.Error("orchestrator stopped", "error", err)
		os.Exit(1)
	}
}

func run(opts options, contentHTTP *http.Client) error {
	if opts.seed && opts.replay != "" {
		return errors.New("-seed and -replay cannot be combined")
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	lock, err := acquireInstanceLock(cfg.StateFile + ".lock")
	if err != nil {
		return err
	}
	defer func() { _ = lock.Close() }()
	// Subtract the margin to check MAX_AGE + margin without overflow.
	if cfg.MaxAge > poster.MaxLookback-recentMargin {
		return fmt.Errorf("MAX_AGE must be at most %s, because the poster reads at most %s of X history, got %s",
			poster.MaxLookback-recentMargin, poster.MaxLookback, cfg.MaxAge)
	}

	if contentHTTP == nil {
		contentHTTP, err = safehttp.New(cfg.FeedURL, cfg.AllowedHosts)
		if err != nil {
			return fmt.Errorf("configure content HTTP client: %w", err)
		}
	}

	store, err := loadStore(cfg.StateFile, opts.seed)
	if err != nil {
		return err
	}
	a := &app{
		cfg:    cfg,
		store:  store,
		http:   contentHTTP,
		poster: poster.New(cfg.PosterURL),
		now:    time.Now,
		status: operational.New(3 * cfg.PollInterval),
	}
	slog.Info("config", "feed", cfg.FeedURL, "poster", cfg.PosterURL, "interval", cfg.PollInterval, "dry_run", cfg.DryRun)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	switch {
	case opts.seed:
		if err := a.seed(ctx); err != nil {
			return fmt.Errorf("seed state: %w", err)
		}
		return nil
	case opts.replay != "":
		return a.replay(ctx, opts.replay)
	}

	a.status.Refresh(store.Items)
	a.alerts = newAlerts(cfg)
	defer a.alerts.Close()

	if opts.once {
		return a.pollAndReport(ctx)
	}
	return a.serve(ctx, stop)
}

// newAlerts disables mail during dry runs, whose unsaved state would repeat notifications.
func newAlerts(cfg *config.Config) *notify.Service {
	switch {
	case cfg.DryRun:
		slog.Info("email alerting disabled during a dry run")
		return nil
	case !cfg.Graph.Complete():
		slog.Info("email alerting disabled; Microsoft Graph settings are incomplete")
	default:
		slog.Info("email alerting enabled", "recipients", len(cfg.Graph.Recipients), "reminder_interval", cfg.AlertReminder)
	}
	return notify.New(&cfg.Graph, cfg.AlertReminder)
}

func (a *app) serve(ctx context.Context, stop context.CancelFunc) error {
	// Detect port conflicts before a poll can publish anything.
	listener, err := net.Listen("tcp", statusAddr)
	if err != nil {
		return fmt.Errorf("status server: %w", err)
	}
	statusServer := &http.Server{
		Handler:           a.status.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}
	// Buffer Serve's result so shutdown cannot strand its goroutine.
	serverErr := make(chan error, 1)
	go func() { serverErr <- statusServer.Serve(listener) }()
	a.startedAt = a.now()
	var monitor sync.WaitGroup
	monitor.Go(func() { a.monitorOperationalAlerts(ctx) })
	defer func() {
		stop()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), serverShutdownTimeout)
		defer cancel()
		if err := statusServer.Shutdown(shutdownCtx); err != nil {
			slog.Warn("status server shutdown failed", "error", err)
		}
		monitor.Wait()
	}()

	ticker := time.NewTicker(a.cfg.PollInterval)
	defer ticker.Stop()
	for {
		if err := a.pollAndReport(ctx); err != nil && ctx.Err() == nil {
			slog.Error("poll failed", "error", err)
		}
		select {
		case <-ctx.Done():
			slog.Info("shutting down")
			return nil
		case err := <-serverErr:
			return fmt.Errorf("status server: %w", err)
		case <-ticker.C:
		}
	}
}

func (a *app) pollAndReport(ctx context.Context) error {
	if err := a.poll(ctx); err != nil {
		a.status.RecordPollError(err)
		return err
	}
	a.status.RecordPoll(a.now())
	a.pingHeartbeat(ctx)
	return nil
}

// loadStore requires existing state for polling and missing state for seeding.
func loadStore(path string, seed bool) (*state.Store, error) {
	store, err := state.Load(path)
	if err != nil {
		return nil, err
	}
	switch {
	case seed && store.Exists():
		return nil, fmt.Errorf("state file %q already exists; -seed only initializes missing state", path)
	case !seed && !store.Exists():
		return nil, fmt.Errorf("state file %q is missing; initialize it with -seed (see README.md)", path)
	}
	return store, nil
}

// seed marks the current feed as handled to avoid posting the initial backlog.
func (a *app) seed(ctx context.Context) error {
	items, err := feed.Fetch(ctx, a.http, a.cfg.FeedURL)
	if err != nil {
		return err
	}
	now := a.now()
	for _, item := range items {
		a.store.SetAt(item.GUID, &state.Entry{
			Title:       item.Title,
			Link:        item.Link,
			PublishedAt: item.Published,
			Status:      state.StatusSeeded,
		}, now)
	}
	if err := a.save(); err != nil {
		return err
	}
	slog.Info("first run: marked current feed items as seen", "count", len(items), "dry_run", a.cfg.DryRun)
	return nil
}

func (a *app) replay(ctx context.Context, guid string) error {
	entry, ok := a.store.Items[guid]
	if !ok {
		return fmt.Errorf("replay GUID %q is not present in state", guid)
	}
	// A replay forgets the headline, and dedupe cannot see a headline without its article link.
	if entry.PostURL != "" && entry.Status != state.StatusPosted {
		return fmt.Errorf("cannot replay GUID %q: its headline was confirmed at %s, but the article is not complete; check X and, if the article link is missing, add it as a reply (deleting the headline alone does not enable replay)", guid, entry.PostURL)
	}
	items, err := feed.Fetch(ctx, a.http, a.cfg.FeedURL)
	if err != nil {
		return fmt.Errorf("fetch current feed for replay: %w", err)
	}
	i := slices.IndexFunc(items, func(item feed.Item) bool { return item.GUID == guid })
	if i < 0 {
		return fmt.Errorf("replay GUID %q is not present in the current feed", guid)
	}
	now := a.now()
	if age := now.Sub(items[i].Published); age > poster.MaxLookback {
		return fmt.Errorf("replay GUID %q requires %d hours of X history; the poster maximum is %d hours",
			guid, poster.LookbackHours(age), poster.MaxLookbackHours)
	}

	retry := state.Entry{
		Title:             entry.Title,
		Link:              entry.Link,
		PublishedAt:       entry.PublishedAt,
		Status:            state.StatusRetry,
		ReplayRequestedAt: now.UTC(),
	}
	a.store.SetAt(guid, &retry, now)
	if err := a.save(); err != nil {
		return fmt.Errorf("save replay state: %w", err)
	}
	slog.Info("item reset for replay", "guid", guid, "title", retry.Title, "dry_run", a.cfg.DryRun)
	return nil
}

// recoverPosting marks unfinished attempts uncertain; a failed save is not retried by the next poll.
// Memory stays uncertain and restarts recover posting again; a later successful record saves the whole store.
func (a *app) recoverPosting() bool {
	changed := false
	now := a.now()
	for guid := range a.store.Items {
		entry := a.store.Items[guid]
		if entry.Status != state.StatusPosting {
			continue
		}
		entry.Status = state.StatusUncertain
		entry.LastError = "post outcome was not saved (orchestrator stopped or the state write failed)"
		entry.NextAttemptAt = now.Add(uncertainMinimum)
		slog.Warn("attempt interrupted before its outcome was saved; it is uncertain", "guid", guid, "title", entry.Title, "post", entry.PostURL, "attempts", entry.Attempts)
		a.store.SetAt(guid, &entry, now)
		changed = true
	}
	return changed
}

func (a *app) poll(ctx context.Context) error {
	if a.recoverPosting() {
		if err := a.save(); err != nil {
			return fmt.Errorf("save recovered state: %w", err)
		}
	}
	items, err := feed.Fetch(ctx, a.http, a.cfg.FeedURL)
	if err != nil {
		return err
	}

	now := a.now()
	// Expire unlisted items and report added videos before a duplicate-check failure can block them.
	if err := a.expireUnlisted(items, now); err != nil {
		return err
	}
	if err := a.alertAddedVideos(items, now); err != nil {
		return err
	}
	workflow := &pollState{now: now, lookback: a.recentLookback(items, now)}
	for _, item := range items {
		if err := a.processItem(ctx, &item, workflow); err != nil {
			return err
		}
	}
	a.alertUnfinished(a.now())
	return nil
}

// alertUnfinished mails once per serve run about each article not complete on X an hour after it became
// due and the run started; record mails when it completes. Failing polls raise the stale-poll alert instead.
func (a *app) alertUnfinished(now time.Time) {
	if a.startedAt.IsZero() || now.Sub(a.startedAt) < unfinishedAlertAfter {
		return
	}
	for guid := range a.store.Items {
		entry := a.store.Items[guid]
		if a.store.Done(guid) || a.unfinished[guid] || now.Sub(dueAt(&entry)) < unfinishedAlertAfter {
			continue
		}
		if a.unfinished == nil {
			a.unfinished = map[string]bool{}
		}
		a.unfinished[guid] = true
		a.alerts.Notify(notify.Event{Key: "workflow:unfinished:" + guid, Summary: "Article is not complete on X after an hour",
			Details: fmt.Sprintf("%s\nStatus: %s after %d attempts\nLast error: %s\nCheck X; it may need to be posted or completed by hand.",
				articleDetails(guid, &entry), entry.Status, entry.Attempts, entry.LastError)})
	}
}

// expireUnlisted expires pending entries outside the feed; withdrawn articles must not post.
// Without a publication date, only a replay within MAX_AGE keeps an entry pending.
func (a *app) expireUnlisted(items []feed.Item, now time.Time) error {
	listed := make(map[string]bool, len(items))
	for _, item := range items {
		listed[item.GUID] = true
	}
	for guid := range a.store.Items {
		if listed[guid] || a.store.Done(guid) {
			continue
		}
		entry := a.store.Items[guid]
		if !a.expired(&entry, now) {
			continue
		}
		if err := a.recordExpired(guid, &entry); err != nil {
			return err
		}
	}
	return nil
}

// alertAddedVideos flags new videos once, leaving published posts unchanged.
func (a *app) alertAddedVideos(items []feed.Item, now time.Time) error {
	for _, item := range items {
		entry := a.store.Items[item.GUID]
		if entry.Status != state.StatusPosted || !entry.AwaitingVideo || item.VideoURL == "" || a.expired(&entry, now) {
			continue
		}
		slog.Warn("video added after posting; the post is unchanged", "title", entry.Title, "post", entry.PostURL, "video", item.VideoURL)
		entry.AwaitingVideo = false
		if err := a.record(item.GUID, &entry); err != nil {
			return err
		}
		a.alerts.Notify(notify.Event{
			Key:     "workflow:video-added:" + item.GUID,
			Summary: "Video added after posting",
			Details: articleDetails(item.GUID, &entry) + "\nVideo: " + item.VideoURL,
		})
	}
	return nil
}

func (a *app) processItem(ctx context.Context, item *feed.Item, workflow *pollState) error {
	if a.store.Done(item.GUID) {
		return nil
	}
	entry := a.store.Items[item.GUID]
	// The feed is authoritative for listed items' metadata, including replays.
	entry.Title, entry.Link, entry.PublishedAt = item.Title, item.Link, item.Published
	if a.expired(&entry, workflow.now) {
		return a.recordExpired(item.GUID, &entry)
	}
	if age := workflow.now.Sub(item.Published); age > workflow.lookback {
		// Only replays get here: unexpired items are within MAX_AGE, inside the lookback.
		return a.recordBeyondLookback(item.GUID, &entry, age)
	}
	if workflow.now.Before(eligibleAt(&entry)) {
		return nil
	}

	if !workflow.recentLoaded {
		// Only a complete timeline can rule out duplicates.
		recent, err := a.recentPosts(ctx, workflow)
		if err != nil {
			return fmt.Errorf("check X for existing posts: %w", err)
		}
		workflow.recent = recent
		workflow.recentLoaded = true
		a.status.RecordXCheck(a.now())
	}
	candidates := workflow.recent
	if entry.PostURL != "" {
		// Only a link reply under this entry's own post completes it.
		candidates = dedupe.RepliesTo(entry.PostURL, workflow.recent)
	}
	if existing := dedupe.Find(item.Link, candidates); existing != nil {
		slog.Info("already on X, not posting", "title", item.Title, "post", existing.URL)
		entry.Status = state.StatusPosted
		entry.PostURL = existing.URL
		if existing.ReplyTo != "" {
			entry.PostURL, entry.ReplyURL = existing.ReplyTo, existing.URL
		}
		entry.FoundOnX = true
		entry.LastError = ""
		return a.record(item.GUID, &entry)
	}
	// An uncertain publication must be reconciled by its article link, never by headline alone.
	if entry.PostURL == "" && entry.Attempts > 0 && entry.Status == state.StatusUncertain {
		return a.record(item.GUID, &entry)
	}
	// Waiting records nothing; it ends when X shows the article link or this entry expires with its alert.
	if owner := a.pendingPost(item.GUID, &entry); owner != "" {
		slog.Info("another feed entry for this article has or may have its headline on X; waiting", "title", item.Title, "owner_guid", owner)
		return nil
	}

	if workflow.attempted && !a.cfg.DryRun {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(a.cfg.PostDelay):
		}
	}
	linked, err := a.publish(ctx, item, &entry)
	if err != nil {
		return err
	}
	if linked != nil {
		workflow.recent = append(workflow.recent, *linked)
	}
	workflow.attempted = true
	return nil
}

// Posts and replies use different response shapes, so each kind needs a known match.
func (a *app) recentPosts(ctx context.Context, workflow *pollState) ([]poster.Post, error) {
	recent, err := a.poster.Recent(ctx, workflow.lookback)
	if err != nil {
		return nil, err
	}
	for kind, name := range []string{"posts", "link replies"} {
		missing := 0
		for guid := range a.store.Items {
			saved := a.store.Items[guid]
			url := []string{saved.PostURL, saved.ReplyURL}[kind]
			postedAt, ok := dedupe.PostTime(url)
			if !ok || postedAt.Before(workflow.now.Add(-workflow.lookback)) {
				continue
			}
			if slices.ContainsFunc(recent, func(post poster.Post) bool { return dedupe.SamePost(url, post.URL) }) {
				missing = 0
				break
			}
			missing++
		}
		if missing > 0 {
			return nil, fmt.Errorf("timeline is missing all %d known %s", missing, name)
		}
	}
	return recent, nil
}

// pendingPost returns the GUID of another entry whose headline for this article is or may be on X,
// or "": this entry then does not publish the article again, also after that entry expired or
// while the timeline lags behind its post. An entry with a headline of its own never waits, so no
// two entries wait on each other.
func (a *app) pendingPost(guid string, entry *state.Entry) string {
	if headlineOnX(entry) {
		return ""
	}
	return a.headlineSibling(guid, entry.Link)
}

// headlineSibling returns the GUID of another entry for the article at link for which headlineOnX
// holds, or "".
func (a *app) headlineSibling(guid, link string) string {
	for other := range a.store.Items {
		entry := a.store.Items[other]
		if other != guid && headlineOnX(&entry) && dedupe.SameLink(link, entry.Link) {
			return other
		}
	}
	return ""
}

// headlineOnX reports whether entry's headline is or may be on X: it has a post, or an uncertain
// headline-only attempt, also after it expired. An attempt that carried the link is found on X by
// it instead.
func headlineOnX(entry *state.Entry) bool {
	if entry.PostURL != "" {
		return true
	}
	// Older state lacks LinkInPost; text posts have always carried the link.
	if entry.LinkInPost || entry.Format == state.FormatText {
		return false
	}
	return entry.Status == state.StatusUncertain || entry.Status == state.StatusFailedTerminal && strings.HasPrefix(entry.LastError, uncertainExpired)
}

// recentLookback includes pending replays; truncating it could miss duplicates.
func (a *app) recentLookback(items []feed.Item, now time.Time) time.Duration {
	lookback := a.cfg.MaxAge + recentMargin
	for _, item := range items {
		if a.store.Done(item.GUID) {
			continue
		}
		entry := a.store.Items[item.GUID]
		if age := now.Sub(item.Published); !entry.ReplayRequestedAt.IsZero() && age <= poster.MaxLookback {
			lookback = max(lookback, age)
		}
	}
	return lookback
}

func dueAt(entry *state.Entry) time.Time {
	if entry.ReplayRequestedAt.After(entry.PublishedAt) {
		return entry.ReplayRequestedAt
	}
	return entry.PublishedAt
}

func (a *app) expired(entry *state.Entry, now time.Time) bool {
	return now.Sub(dueAt(entry)) > a.cfg.MaxAge
}

// uncertainExpired starts the error of an entry that gave up after an uncertain attempt without a
// known post, at MAX_AGE or beyond the X history. headlineOnX matches it, also in state saved by
// earlier releases, so the text must not change.
const uncertainExpired = "retry window expired while the outcome was uncertain"

func (a *app) recordExpired(guid string, entry *state.Entry) error {
	// An expiring entry without a post of its own points to another entry whose headline is or may be on X.
	sibling := a.siblingNote(guid, entry.Link)
	previousError := entry.LastError
	if previousError != "" {
		previousError = ": " + previousError
	}
	switch {
	case entry.Status == "": // not in state yet
		entry.Status = state.StatusMissed
		entry.LastError = sibling
		slog.Error("article became too old before it could be posted", "title", entry.Title, "published_at", entry.PublishedAt, "last_error", entry.LastError)
	case entry.PostURL != "":
		entry.Status = state.StatusFailedTerminal
		entry.LastError = "the post is on X, but its link reply may be missing; check it and add the article link manually" + previousError
		slog.Error("retry window expired before the link reply was confirmed; the article link must be added manually", "title", entry.Title, "post", entry.PostURL, "attempts", entry.Attempts, "last_error", entry.LastError)
	case entry.Status == state.StatusUncertain:
		entry.Status = state.StatusFailedTerminal
		entry.LastError = uncertainExpired + "; the post may already be on X and must be checked manually" + previousError
		if sibling != "" {
			entry.LastError += "; " + sibling
		}
		slog.Error("uncertain retry window expired; the post may already be on X and must be checked manually", "title", entry.Title, "attempts", entry.Attempts, "last_error", entry.LastError)
	default:
		entry.Status = state.StatusFailedTerminal
		if sibling != "" {
			entry.LastError = strings.TrimPrefix(entry.LastError+"; "+sibling, "; ")
		}
		slog.Error("retry window expired", "title", entry.Title, "attempts", entry.Attempts, "last_error", entry.LastError)
	}
	return a.record(guid, entry)
}

func (a *app) recordBeyondLookback(guid string, entry *state.Entry, age time.Duration) error {
	entry.LastError = fmt.Sprintf("article is %d hours old, beyond the %d hours of X history the poster can check; check X manually",
		poster.LookbackHours(age), poster.MaxLookbackHours)
	if entry.Status == state.StatusUncertain {
		// Keep the marker headlineOnX reads: the uncertain headline may be on X.
		entry.LastError = uncertainExpired + "; " + entry.LastError
	}
	entry.Status = state.StatusFailedTerminal
	slog.Error("article cannot be checked against X and needs manual review", "guid", guid, "title", entry.Title, "error", entry.LastError)
	return a.record(guid, entry)
}

// siblingNote points to another entry whose headline is or may be on X.
func (a *app) siblingNote(guid, link string) string {
	sibling := a.headlineSibling(guid, link)
	if sibling == "" {
		return ""
	}
	if post := a.store.Items[sibling].PostURL; post != "" {
		return "covered by feed entry " + sibling + ", whose headline is on X as " + post + "; do not post this article again"
	}
	return "covered by feed entry " + sibling + ", whose headline may be on X without its link; post this article only if X shows no post with its headline"
}

// publish posts the article, then its link reply when the post leaves the link out.
// It returns the post that carries the link once the article is complete on X.
func (a *app) publish(ctx context.Context, item *feed.Item, entry *state.Entry) (*poster.Post, error) {
	if entry.PostURL == "" {
		if err := a.publishPost(ctx, item, entry); err != nil || entry.PostURL == "" {
			return nil, err
		}
		if entry.Status == state.StatusPosted {
			return &poster.Post{URL: entry.PostURL, URLs: []string{item.Link}}, nil
		}
	}
	return a.publishReply(ctx, item, entry)
}

// publishPost records post failures, including in-flight cancellation, as workflow state.
// A confirmed post that awaits its link reply keeps a pending status with its URL.
// Preparation and state-save errors stop the poll.
func (a *app) publishPost(ctx context.Context, item *feed.Item, entry *state.Entry) error {
	if item.Title == "" {
		// A new post needs its headline. The entry stays pending, so a long wait still alerts.
		entry.Status, entry.LastError = state.StatusRetry, "the feed item has no title yet"
		slog.Info("feed item has no title yet; waiting", "guid", item.GUID, "link", item.Link)
		return a.record(item.GUID, entry)
	}
	log := slog.With("title", item.Title, "link", item.Link)
	for {
		img, video, err := a.prepareMedia(ctx, item, entry)
		if err != nil {
			return err
		}
		// Text-only posts keep the link: its preview card is their only image.
		withReply := a.cfg.LinkInReply && entry.Format != state.FormatText
		text := postText(item)
		if withReply {
			text = headline(item)
		}
		// Release the potentially large file before any image/text fallback.
		closeVideo := func() {
			if video != nil {
				if err := video.Close(); err != nil {
					log.Warn("remove downloaded video", "error", err)
				}
			}
		}
		if err := ctx.Err(); err != nil {
			closeVideo()
			return err
		}
		if a.cfg.DryRun {
			var reply string
			if withReply {
				reply = a.replyText(item)
			}
			// Caption checks need the API key held only by the poster.
			log.Info("dry run: predicted post; captions, upload and browser outcome unverified", "text", text, "reply", reply, "format", entry.Format, "fallback_reason", entry.FallbackReason)
			closeVideo()
			entry.Status = state.StatusPosted // in-memory preview only
			return a.record(item.GUID, entry)
		}

		if err := a.beginAttempt(ctx, item.GUID, entry, !withReply); err != nil {
			closeVideo()
			return err
		}
		var result poster.Result
		var postErr error
		if video != nil {
			result, postErr = a.poster.PostVideo(ctx, text, video, entry.Format == state.FormatVideoCaptions)
		} else {
			result.URL, postErr = a.poster.Post(ctx, text, img)
		}
		closeVideo()
		if video != nil && result.Captions == poster.CaptionsNone {
			entry.Format = state.FormatVideo
			if result.FallbackReason != "" {
				entry.FallbackReason = result.FallbackReason
			}
			log.Info("video captions skipped", "reason", entry.FallbackReason)
		}
		if postErr == nil {
			entry.Status, entry.PostURL, entry.LastError = state.StatusPosted, result.URL, ""
			if withReply {
				// Saved before the reply, so a retry never posts the article twice.
				entry.Status = state.StatusRetry
			}
			log.Info("posted", "post", result.URL, "format", entry.Format, "captions", result.Captions, "fallback_reason", entry.FallbackReason, "link_reply", withReply)
			return a.record(item.GUID, entry)
		}
		entry.LastError = postErr.Error()
		pe, _ := errors.AsType[*poster.PostError](postErr)
		if next := fallbackFormat(entry.Format, pe); next != "" {
			if err := a.advanceFormat(ctx, item.GUID, entry, next, entry.LastError); err != nil {
				return err
			}
			continue
		}
		a.scheduleRetry(entry, postErr)
		log.Warn("post failed; will reconcile before retrying", "status", entry.Status, "attempts", entry.Attempts, "next_attempt_at", entry.NextAttemptAt, "error", postErr)
		return a.record(item.GUID, entry)
	}
}

// publishReply adds the article link under the confirmed post at entry.PostURL.
func (a *app) publishReply(ctx context.Context, item *feed.Item, entry *state.Entry) (*poster.Post, error) {
	log := slog.With("title", item.Title, "link", item.Link, "post", entry.PostURL)
	text := a.replyText(item)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if a.cfg.DryRun {
		log.Info("dry run: predicted link reply; browser outcome unverified", "text", text)
		entry.Status = state.StatusPosted // in-memory preview only
		return nil, a.record(item.GUID, entry)
	}

	if err := a.beginAttempt(ctx, item.GUID, entry, entry.LinkInPost); err != nil {
		return nil, err
	}
	url, err := a.poster.Reply(ctx, entry.PostURL, text)
	if err == nil {
		entry.Status, entry.ReplyURL, entry.LastError = state.StatusPosted, url, ""
		log.Info("link reply posted", "reply", url)
		return &poster.Post{URL: url, URLs: []string{item.Link}, ReplyTo: entry.PostURL}, a.record(item.GUID, entry)
	}
	entry.LastError = "link reply: " + err.Error()
	a.scheduleRetry(entry, err)
	log.Warn("link reply failed; will reconcile before retrying", "status", entry.Status, "attempts", entry.Attempts, "next_attempt_at", entry.NextAttemptAt, "error", err)
	return nil, a.record(item.GUID, entry)
}

// beginAttempt saves the attempt before the poster call, so a crash leaves it uncertain rather than unrecorded.
func (a *app) beginAttempt(ctx context.Context, guid string, entry *state.Entry, linkInPost bool) error {
	previous := *entry
	entry.Status = state.StatusPosting
	entry.Attempts++
	entry.NextAttemptAt = time.Time{}
	entry.LinkInPost = linkInPost
	if err := a.record(guid, entry); err != nil {
		return fmt.Errorf("save write-ahead state: %w", err)
	}
	if err := ctx.Err(); err != nil {
		*entry = previous
		if entry.Status == "" {
			entry.Status = state.StatusRetry
		}
		entry.LastError = "stopped before the poster call; nothing was sent"
		if saveErr := a.record(guid, entry); saveErr != nil {
			return fmt.Errorf("save stopped attempt state: %w", saveErr)
		}
		return err
	}
	return nil
}

// scheduleRetry delays the next attempt; only confirmed pre-click failures avoid the uncertain-outcome delay.
func (a *app) scheduleRetry(entry *state.Entry, err error) {
	entry.Status = state.StatusRetry
	delay := retryDelay(entry.Attempts)
	if pe, known := errors.AsType[*poster.PostError](err); !known || pe.Clicked {
		entry.Status = state.StatusUncertain
		delay = max(delay, uncertainMinimum)
	}
	entry.NextAttemptAt = a.now().Add(delay)
}

// Download failures and matching pre-click upload failures share this downgrade path.
var fallbackChain = map[string]struct{ stage, next string }{
	state.FormatVideoCaptions: {stage: poster.StageVideo, next: state.FormatImage},
	state.FormatVideo:         {stage: poster.StageVideo, next: state.FormatImage},
	state.FormatImage:         {stage: poster.StageImage, next: state.FormatText},
}

func fallbackFormat(format string, err *poster.PostError) string {
	if err == nil || err.Clicked {
		return ""
	}
	if step, ok := fallbackChain[format]; ok && err.Stage == step.stage {
		return step.next
	}
	return ""
}

// advanceFormat persists a downgrade before any work on the next format.
func (a *app) advanceFormat(ctx context.Context, guid string, entry *state.Entry, format, reason string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	slog.Info("media fallback", "title", entry.Title, "from", entry.Format, "to", format, "reason", reason)
	entry.Format, entry.FallbackReason = format, reason
	entry.Status = state.StatusRetry
	if err := a.record(guid, entry); err != nil {
		return fmt.Errorf("save fallback state: %w", err)
	}
	return nil
}

// prepareMedia resumes the saved format and only downgrades.
func (a *app) prepareMedia(ctx context.Context, item *feed.Item, entry *state.Entry) (*article.Image, *article.Video, error) {
	if entry.Format == "" {
		entry.Format = state.FormatImage
		if item.VideoURL != "" {
			entry.Format = state.FormatVideoCaptions
		}
		entry.AwaitingVideo = item.VideoURL == ""
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		var err error
		switch entry.Format {
		case state.FormatVideoCaptions, state.FormatVideo:
			var video *article.Video
			video, err = article.FetchVideo(ctx, a.http, item.VideoURL)
			if err == nil {
				return nil, video, nil
			}
		case state.FormatImage:
			var img *article.Image
			img, err = article.FetchImage(ctx, a.http, item.Link)
			if err == nil {
				return img, nil, nil
			}
		case state.FormatText:
			return nil, nil, nil
		default:
			return nil, nil, fmt.Errorf("unknown publication format %q", entry.Format)
		}
		if err := a.advanceFormat(ctx, item.GUID, entry, fallbackChain[entry.Format].next, err.Error()); err != nil {
			return nil, nil, err
		}
	}
}

func retryDelay(attempts int) time.Duration {
	delay := retryInitial
	for attempt := 1; attempt < attempts && delay < retryMaximum; attempt++ {
		delay *= 2
	}
	return min(delay, retryMaximum)
}

// eligibleAt enforces the uncertainty delay even if next_attempt_at is missing or early.
func eligibleAt(entry *state.Entry) time.Time {
	eligible := entry.NextAttemptAt
	if entry.Status == state.StatusUncertain {
		minimum := entry.UpdatedAt.Add(uncertainMinimum)
		if minimum.After(eligible) {
			eligible = minimum
		}
	}
	return eligible
}

// record saves the outcome, restoring the stored entry if the disk write fails.
// Final outcomes clear retry timing and replay markers.
func (a *app) record(guid string, entry *state.Entry) error {
	switch entry.Status {
	case state.StatusPosted, state.StatusMissed, state.StatusFailedTerminal:
		entry.NextAttemptAt = time.Time{}
		entry.ReplayRequestedAt = time.Time{}
	}
	previous, existed := a.store.Items[guid]
	a.store.SetAt(guid, entry, a.now())
	if err := a.save(); err != nil {
		if existed {
			a.store.Items[guid] = previous
		} else {
			delete(a.store.Items, guid)
		}
		return err
	}
	if event, ok := workflowAlert(guid, &previous, entry); ok {
		a.alerts.Notify(event)
	}
	if entry.Status == state.StatusPosted && a.unfinished[guid] {
		delete(a.unfinished, guid)
		a.alerts.Notify(notify.Event{Key: "workflow:unfinished:" + guid, Summary: "Article is now complete on X", Details: articleDetails(guid, entry)})
	}
	return nil
}

func workflowAlert(guid string, previous, entry *state.Entry) (notify.Event, bool) {
	if previous.Status == entry.Status {
		return notify.Event{}, false
	}
	var summary string
	switch entry.Status {
	case state.StatusMissed:
		summary = "Article was missed"
	case state.StatusFailedTerminal:
		summary = "Article posting failed permanently"
	default:
		return notify.Event{}, false
	}
	details := articleDetails(guid, entry)
	if entry.LastError != "" {
		details += "\nError: " + entry.LastError
	}
	return notify.Event{
		Key:     fmt.Sprintf("workflow:%s:%s", entry.Status, guid),
		Summary: summary,
		Details: details,
	}, true
}

func articleDetails(guid string, entry *state.Entry) string {
	details := fmt.Sprintf("GUID: %s\nTitle: %s\nLink: %s", guid, entry.Title, entry.Link)
	if entry.PostURL != "" {
		details += "\nPost: " + entry.PostURL
	}
	return details
}

func (a *app) monitorOperationalAlerts(ctx context.Context) {
	if !a.alerts.IsConfigured() {
		return
	}
	ticker := time.NewTicker(alertCheckInterval)
	defer ticker.Stop()
	for {
		a.evaluateOperationalAlerts(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (a *app) evaluateOperationalAlerts(ctx context.Context) {
	checkCtx, cancel := context.WithTimeout(ctx, operationalTimeout)
	err := a.poster.Ready(checkCtx)
	cancel()
	// Judge freshness after the check, which can take up to operationalTimeout.
	now := a.now()
	var summaries, details []string
	if err == nil {
		a.posterNotReadySince = time.Time{}
	} else if a.posterNotReadySince.IsZero() {
		a.posterNotReadySince = now
	}
	if err != nil && now.Sub(a.posterNotReadySince) >= a.cfg.PosterNotReadyAfter {
		summaries = append(summaries, "Poster is not ready")
		details = append(details, fmt.Sprintf("The poster has not been ready since %s. Error: %v", a.posterNotReadySince.UTC().Format(time.RFC3339), err))
	}

	snapshot := a.status.Snapshot()
	lastPoll := a.startedAt
	if snapshot.LastSuccessfulPoll != nil {
		lastPoll = *snapshot.LastSuccessfulPoll
	}
	if now.Sub(lastPoll) >= a.cfg.PollStaleAfter {
		summaries = append(summaries, "Orchestrator polls are stale")
		stale := fmt.Sprintf("No successful poll since %s.", lastPoll.UTC().Format(time.RFC3339))
		if snapshot.LastPollError != "" {
			stale += " Last error: " + snapshot.LastPollError
		}
		details = append(details, stale)
	}

	switch {
	case len(summaries) > 0:
		// A condition that starts during an active alert shows up in its reminder, if it still holds then.
		a.alerts.Alert(notify.Event{Key: operationalKey, Summary: strings.Join(summaries, "; "), Details: strings.Join(details, "\n")})
	case err == nil && snapshot.LastSuccessfulPoll != nil:
		// Recovery needs a ready poster and a successful poll; one that is not ready keeps the alert open
		// also before its own threshold.
		a.alerts.Resolve(notify.Event{
			Key:     operationalKey,
			Summary: "Poster and polling recovered",
			Details: "The poster is ready and polls succeed again.",
		})
	}
}

func (a *app) pingHeartbeat(ctx context.Context) {
	if a.cfg.HeartbeatURL == "" || a.cfg.DryRun {
		return
	}
	heartbeatCtx, cancel := context.WithTimeout(ctx, operationalTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(heartbeatCtx, http.MethodGet, a.cfg.HeartbeatURL, http.NoBody)
	if err != nil {
		slog.Warn("heartbeat request could not be created", "error", err)
		return
	}
	// The heartbeat is operator-configured, so it skips the content restrictions.
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		slog.Warn("heartbeat failed", "error", err)
		return
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= http.StatusBadRequest {
		slog.Warn("heartbeat returned an error", "status", resp.Status)
	}
}

// save persists state and refreshes status; dry runs update status only.
func (a *app) save() error {
	if !a.cfg.DryRun {
		if err := a.store.Save(); err != nil {
			return err
		}
	}
	a.status.Refresh(a.store.Items)
	return nil
}

// headline is the post text when the link follows in a reply.
func headline(item *feed.Item) string {
	title := item.Title
	if runes := []rune(title); len(runes) > maxTitleRunes {
		title = string(runes[:maxTitleRunes-1]) + "…"
	}
	return title
}

func postText(item *feed.Item) string {
	return headline(item) + " " + item.Link
}

func (a *app) replyText(item *feed.Item) string {
	return a.cfg.ReplyText + " " + item.Link
}
