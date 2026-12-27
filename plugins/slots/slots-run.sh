#!/bin/sh
# Run a foreground command under a renewable Machine Slots use.
wrapper_version='@SLOTS_WRAPPER_VERSION@'
interval=${SLOTS_RUN_TEST_STEP:-1}
use= loop= cleaned= acquire_pid= acquire_signalled= mirror_loop=
cleanup() {
  [ -n "$cleaned" ] && return
  cleaned=1
  return_state_close
  [ -z "$mirror_loop" ] || stop_mirror_watch
  if [ -n "${hp:-}" ]; then
    pkill -P "$hp" 2>/dev/null || :; kill "$hp" 2>/dev/null || :; wait "$hp" 2>/dev/null || :; hp=
  fi
  if [ -n "$loop" ]; then
    : > "$dir/stop"
    n=0
    while kill -0 "$loop" 2>/dev/null && [ "$n" -lt 5 ]; do sleep "$interval"; n=$((n + 1)); done
    if kill -0 "$loop" 2>/dev/null; then kill -KILL "$loop" 2>/dev/null; fi
    wait "$loop" 2>/dev/null
  fi
  if [ -n "$use" ]; then
    outcome=exit:$1
    [ -z "$interrupted" ] || outcome=cancelled
    if [ -n "$retry" ] && [ -z "$interrupted" ]; then
      if [ -n "$clock_fallback" ]; then outcome=docker-clock; else outcome=setup-failed; fi
    fi
    done_step=
    [ "$outcome" != setup-failed ] || done_step=$setup_step
    finish_use "$outcome" "$done_step" 10
  fi
  if [ -n "${tmp_name:-}" ] && [ -n "${perl:-}" ]; then "$perl" -e "$PL" tmprm "$HOME/.bb-slots/tmp" "$tmp_name" >/dev/null 2>&1 || :; fi
  rm -rf "$dir"
}
# The state of a remote run's return, kept on this machine in ~/.bb-slots/return-state/<term>: a later run reads it, and so does whoever
# looks into a leftover marker. rs_result is what the end of the run appends. Writing never fails the run and prints nothing. It names files
# of the other machine, so only this account may read it.
return_state_open() {
  rs_file= rs_result=not-started
  [ -n "${HOME:-}" ] || return 0
  rs_dir=$HOME/.bb-slots/return-state
  (umask 077; mkdir -p "$rs_dir") 2>/dev/null || return 0
  find "$rs_dir" -maxdepth 1 -type f -mtime +7 -exec rm -f {} + >/dev/null 2>&1
  rs_file=$rs_dir/$term
  (umask 077; printf 'pid=%s\nuse=%s\nkey=%s\nhost=%s\n' "$$" "$use" "$key" "$host" >"$rs_file") 2>/dev/null || rs_file=
}
return_state_close() {
  [ -n "${rs_file:-}" ] || return 0
  # What was already applied stays the answer; anything else an interrupt cut short is an interrupt.
  case $rs_result in complete|marker-left|folder-left|partial) ;; *) [ -z "$interrupted" ] || rs_result=interrupted ;; esac
  { printf 'result=%s\n' "$rs_result"; [ "$rs_result" != partial ] || cat "$dir/apply-names"; } 2>/dev/null >>"$rs_file"
}
# An earlier run's warning in the captured output is reworded when its state file on this machine says that its wrapper is still returning the
# result or has returned it. Anything else (another machine, an older wrapper, an abandoned run) keeps the warning.
calm_returns() {
  [ -n "${HOME:-}" ] || return 0
  for cr_term in $(LC_ALL=C sed -n 's/^slots-run: an earlier run from this worktree on this machine (use[^,)]*, run \(term_[a-z0-9]*\)) did not confirm .*/\1/p' "$dir/out"); do
    cr_file=$HOME/.bb-slots/return-state/$cr_term
    [ -f "$cr_file" ] || continue
    case $(sed -n 's/^result=//p' "$cr_file" 2>/dev/null) in
      complete|folder-left) cr_text='has since come back' ;;
      "") cr_pid=$(sed -n 's/^pid=//p' "$cr_file" 2>/dev/null)
        case ${cr_pid:-x} in *[!0-9]*) continue ;; esac
        kill -0 "$cr_pid" 2>/dev/null || continue
        cr_text='is still returning' ;;
      *) continue ;;
    esac
    LC_ALL=C sed "s/^slots-run: an earlier run from this worktree on this machine (\(use[^,)]*\), run $cr_term) did not confirm .*/slots-run: the result of \1 (run $cr_term) $cr_text, nothing is lost/" "$dir/out" >"$dir/out.clean" && mv "$dir/out.clean" "$dir/out"
  done
}
# finish_use <outcome> <setup step or empty> [max waits of $interval]: one `done` for the use. If the call that names a setup step
# fails, retry without the error and then without the step for older Slots; a timed-out done is not repeated.
finish_use() {
  outcome_arg=$1 step_arg=$2 limit=$3 attempt=1 ticks=0
  while :; do
    set -- slots done "$use" --outcome "$outcome_arg"
    [ "$attempt" = 3 ] || [ -z "$step_arg" ] || set -- "$@" --setup-step "$step_arg"
    [ "$attempt" != 1 ] || [ "$outcome_arg" != setup-failed ] || [ -z "$setup_error" ] || set -- "$@" --setup-error "$setup_error"
    if [ -n "$limit" ]; then
      bb "$@" >/dev/null 2>&1 & dp=$!
      while kill -0 "$dp" 2>/dev/null && [ "$ticks" -lt "$limit" ]; do sleep "$interval"; ticks=$((ticks + 1)); done
      if kill -0 "$dp" 2>/dev/null; then kill -KILL "$dp" 2>/dev/null; wait "$dp" 2>/dev/null; return 1; fi
      wait "$dp" 2>/dev/null
    else
      bb "$@" >/dev/null 2>&1
    fi && return 0
    if [ "$attempt" = 1 ] && [ "$outcome_arg" = setup-failed ] && [ -n "$setup_error" ]; then
      attempt=2
    elif [ "$attempt" != 3 ] && [ -n "$step_arg" ]; then
      attempt=3
    else
      return 1
    fi
  done
}
# Wall-clock seconds, so a wrapper that slept or was stopped sees the real elapsed time. SLOTS_RUN_TEST_CLOCK names a file holding the time.
now() { if [ -n "${SLOTS_RUN_TEST_CLOCK:-}" ]; then cat "$SLOTS_RUN_TEST_CLOCK"; else date +%s; fi; }
# random_token <alphabet> <length>: prints <length> random characters of <alphabet> (tr's own syntax), never fewer. Every attempt reads at most 1024
# bytes of /dev/urandom through `head -c`, so the source is finite and nothing keeps reading when the reader is gone, as it would under an ignored
# SIGPIPE inherited from a launcher. Filtering keeps the characters uniform. A second attempt follows a short result (the alphabets are 32 and 36 of
# 256 values, so one is a matter of chance), then status 1 and a message on stderr: no short or empty identifier is ever printed.
random_token() {
  rt_try=0
  while [ "$rt_try" -lt 2 ]; do
    rt_try=$((rt_try + 1))
    rt_all=$(head -c 1024 /dev/urandom 2>/dev/null | LC_ALL=C tr -dc "$1" 2>/dev/null)
    rt_out=$(printf %s "$rt_all" | head -c "$2" 2>/dev/null)
    if [ "${#rt_out}" -eq "$2" ]; then printf %s "$rt_out"; return 0; fi
  done
  echo "slots-run: could not read $2 random characters from /dev/urandom" >&2
  return 1
}
# bounded <deadline> <command...>: run a command (its stdin, stdout and stderr as the caller set them), killing it at that wall-clock time, in seconds
# since the epoch (status 124). The deadline is absolute and is tested before the command is started: a wrapper that was stopped between the moment its
# caller worked the deadline out and this call never starts the command late, and never gets more time than the caller meant.
# The command is waited for with `wait`, so a short one returns as soon as it ends. A watchdog beside it looks at the clock once an $interval and exits
# 124 when it was the one to stop the command. SIGUSR1 ends it, also where the caller ignores TERM, and it takes its own `sleep` with it. A signal that
# only the wrapper notes (`interrupt`) ends a `wait` early, so both waits ask again after such a status.
bounded() {
  b_deadline=$1; shift
  [ "$(now)" -lt "$b_deadline" ] || return 124
  exec 3<&0
  "$@" <&3 & b_pid=$!
  exec 3<&-
  (
    trap '' INT TERM HUP
    b_nap=
    trap '[ -z "$b_nap" ] || kill -KILL "$!" 2>/dev/null; exit 0' USR1
    while kill -0 "$b_pid" 2>/dev/null && [ "$(now)" -lt "$b_deadline" ]; do b_nap=1; sleep "$interval" & wait "$!"; done
    kill -0 "$b_pid" 2>/dev/null || exit 0
    # From here the command ending must not cut short the KILL that follows the TERM.
    trap '' USR1
    kill -TERM "$b_pid" 2>/dev/null; sleep "$interval"; kill -KILL "$b_pid" 2>/dev/null; exit 124
  ) </dev/null >/dev/null 2>&1 & b_watch=$!
  # The redirections keep out the shell's own report of a job that a signal ended (the watchdog may get SIGUSR1 before it has set its trap).
  {
    while :; do signalled=; b_rc=0; wait "$b_pid" || b_rc=$?; [ -n "$signalled" ] && [ "$b_rc" -gt 128 ] || break; done
    kill -USR1 "$b_watch"
    while :; do signalled=; b_fired=0; wait "$b_watch" || b_fired=$?; [ -n "$signalled" ] && [ "$b_fired" -gt 128 ] || break; done
  } 2>/dev/null
  b_watch=
  [ "$b_fired" -ne 124 ] || return 124
  # A wrapper that was stopped while the command finished sees it done after its limit: that counts as timed out, never as success.
  [ "$b_rc" -ne 0 ] || [ "$(now)" -lt "$b_deadline" ] || return 124
  return "$b_rc"
}
# bounded_for <seconds> <command...>: bounded, for work that has no deadline of its own, counted from now.
bounded_for() { bf_secs=$1; shift; bounded $(($(now) + bf_secs)) "$@"; }
error_known() {
  case $1 in
    *"the transfer took longer than "*" minutes") printf transfer-timeout ;;
    *"the upload to this machine is not complete") printf upload-incomplete ;;
    *"an upload part is missing on this machine"|*"the upload is missing on this machine") printf upload-part-missing ;;
    *"the upload on this machine is older than "*" minutes") printf upload-stale ;;
    *"the transfer budget of this attempt ended before it started here"|*"the transfer budget of this attempt ended while waiting for the mirror"|*"the transfer budget of this attempt ended before the command could start") printf budget-ended ;;
    *"could not unpack the worktree"|*"could not unpack the Git snapshot"|*"could not read the Git snapshot") printf unpack-failed ;;
    "slots-run: dependency install failed in "*) printf dependency-install ;;
    *" is locked; remove "*" if no run is active") printf mirror-locked ;;
    *"an earlier run from this worktree on this machine left files that exist only in the mirror "*) printf mirror-unreturned ;;
    *"could not archive the worktree"|*"could not archive the Git snapshot"|*"could not compress the archive"|*"could not split the compressed archive") printf archive-failed ;;
    *"could not record the unreturned marker "*) printf write-failed ;;
    *"Git HEAD or parents differ from the local snapshot") printf git-head ;;
    *"Git origin/main differs from the local snapshot") printf git-main ;;
    *"Git shallow boundary differs from the local snapshot"|*"Git snapshot is unexpectedly shallow") printf git-shallow ;;
    *"Git snapshot history is incomplete") printf git-history ;;
    *"Git status differs from the local snapshot") printf git-status ;;
  esac
}
error_code() {
  ec_line=$1
  ec_http=$(printf '%s\n' "$ec_line" | sed -nE 's/^(Error: )?HTTP ([45][0-9][0-9])([^0-9]|$).*/http-\2/p')
  if [ -n "$ec_http" ]; then printf %s "$ec_http"; return; fi
  ec_known=$(error_known "$ec_line")
  if [ -n "$ec_known" ]; then printf %s "$ec_known"; return; fi
}
# Closed codes of the phase that failed before the command started; the RUNNER marker and `done --setup-step` use the same list.
SETUP_STEPS='git-snapshot include-stage archive upload mirror-init mirror-unpack dependencies mirror-index git-verify remote-cwd input-stage'
# setup_marker <line>: true for this run's setup-failed marker. Sets setup_step to its code, or empty for an old or unrecognized form.
setup_marker() {
  marker_rest=${1#"slots-run setup-failed $nonce"}
  [ "$marker_rest" != "$1" ] || return 1
  setup_step=
  case $marker_rest in
    "") return 0 ;;
    " "*) for marker_code in $SETUP_STEPS; do [ "${marker_rest# }" != "$marker_code" ] || setup_step=$marker_code; done; return 0 ;;
  esac
  return 1
}
# Perl for the other machine, one script with several modes. It travels as an argument, so it holds no single quote.
PL='
use strict; use warnings; use Digest::SHA; use Cwd (); use Fcntl qw(:flock :DEFAULT F_SETFD);
# take_lock <legacy lock directory>: removes the lock directory of a runner of this version that died. Called with the flock held, so no such
# runner is alive. Only a real directory (never a link) holding nothing but a plain marker file goes, and the contents are checked before the marker
# is touched. Returns 0: removed; 1: left as it was (no marker: the lock of an older runner; or more than the marker in it); 3: not a real
# directory, or a marker that is not a plain file. A removal that fails after the marker went puts the marker back.
sub take_lock {
  my ($lk) = @_;
  my @d = lstat($lk);
  return 3 unless @d && -d _ && !-l _;
  my @m = lstat("$lk/flock-owner");
  return 1 unless @m;
  return 3 unless -f _ && !-l _;
  opendir(my $dh, $lk) or return 1;
  my @e = grep { $_ ne "." && $_ ne ".." } readdir $dh; closedir $dh;
  return 1 unless @e == 1 && $e[0] eq "flock-owner";
  unlink "$lk/flock-owner" or return 1;
  unless (rmdir $lk) { if (sysopen(my $o, "$lk/flock-owner", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW)) { close $o } return 1 }
  return 0;
}
# norm_path <path>: the absolute path without empty or . components, or undef when it is relative or has a .. component. Every check of a
# managed folder is made on this form, so a trailing slash or a doubled one never changes what the check sees (a link followed by a slash is
# the folder it points to, not the link).
sub norm_path {
  my ($p) = @_;
  return undef unless defined $p && $p =~ m{\A/};
  my @n;
  for my $c (split m{/+}, $p) { next if $c eq "" || $c eq "."; return undef if $c eq ".."; push @n, $c }
  return undef unless @n;
  return "/" . join("/", @n);
}
# trusted_prefix <normalized path> <1 to accept the temp directories>: the longest of $HOME and, when asked, /tmp, /var/tmp and $TMPDIR that the path
# starts with (on a component boundary), or undef. Those are the only places where a link may stand in the path, because the platform or the owner
# put it there (for example /tmp for /private/tmp); everything below them is ours.
sub trusted_prefix {
  my ($q, $alias) = @_;
  my @c; my $h = norm_path($ENV{HOME}); push @c, $h if defined $h;
  if ($alias) { push @c, "/tmp", "/var/tmp"; my $t = norm_path($ENV{TMPDIR}); push @c, $t if defined $t }
  my $best;
  for my $c (@c) { next unless $q eq $c || index($q, "$c/") == 0; $best = $c if !defined $best || length($c) > length($best) }
  return $best;
}
# checked_path <path> <1 to accept the temp directories> <1 when the path may be missing or end in a file>: the real path of a managed folder, or
# undef. Every component below the trusted prefix (or below / when there is none) is looked at with lstat and must be a real directory, never a
# link: checking only the last component would let a link further up carry every later step out of the managed tree. A missing tail is accepted
# only when asked, and then the result is just the path that was checked.
sub checked_path {
  my ($p, $alias, $loose) = @_;
  my $q = norm_path($p); return undef unless defined $q;
  my $pre = trusted_prefix($q, $alias);
  my ($cur, $rest);
  if (defined $pre) {
    $cur = Cwd::abs_path($pre); return undef unless defined $cur;
    my @s = lstat($cur); return undef unless @s && -d _ && !-l _;
    $rest = substr($q, length($pre));
  } else { $cur = ""; $rest = $q }
  my @parts = grep { length } split m{/}, $rest;
  for my $i (0 .. $#parts) {
    my $next = "$cur/$parts[$i]";
    my @s = lstat($next);
    unless (@s) { return $loose ? "$next/" . join("/", @parts[$i + 1 .. $#parts]) : undef }
    return undef if -l _;
    return undef unless -d _ || ($loose && $i == $#parts);
    $cur = $next;
  }
  return $cur eq "" ? undef : $cur;
}
# managed_root <path> <1 to accept the temp directories>: the real directory a fixed managed folder stands for, or undef.
sub managed_root { my ($p, $alias) = @_; return checked_path($p, $alias, 0) }
# list_dir <verified directory>: its entries, only when the directory opened is the one at that path (never a link put there since the check).
sub list_dir {
  my ($p) = @_;
  my @a = lstat($p); return () unless @a && -d _ && !-l _;
  opendir(my $d, $p) or return ();
  my @b = stat($d);
  unless (@b && $a[0] == $b[0] && $a[1] == $b[1]) { closedir $d; return () }
  my @n = grep { $_ ne "." && $_ ne ".." } readdir $d; closedir $d; return @n;
}
# gocache_lock <verified work folder> <flock operation>: the open lock of the Slots Go cache, inherited by children, or undef.
sub gocache_lock {
  my ($work, $op) = @_;
  my $p = "$work/.gocache.flock";
  sysopen(my $f, $p, O_WRONLY|O_CREAT|O_APPEND|O_NOFOLLOW|O_NONBLOCK, 0600) or return undef;
  my @a = stat($f); my @b = lstat($p);
  return undef unless @a && @b && -f _ && !-l _ && $a[0] == $b[0] && $a[1] == $b[1];
  return undef unless fcntl($f, F_SETFD, 0) && flock($f, $op);
  return $f;
}
my $mode = shift @ARGV;
# The temp root is only trusted when every component and its marker are owned and real.
sub tmp_root {
  my ($root) = @_;
  return undef unless defined $ENV{HOME} && $root eq "$ENV{HOME}/.bb-slots/tmp";
  my $base = "$ENV{HOME}/.bb-slots";
  my $home = managed_root($ENV{HOME}, 0); return undef unless defined $home;
  mkdir $base, 0700 unless lstat($base);
  return undef unless defined managed_root($base, 0);
  my @b = lstat($base); return undef unless @b && $b[4] == $<;
  # Publish a fully marked directory with a no-replace rename. A killed initializer
  # can leave its private staging directory but cannot poison the managed root.
  unless (lstat($root)) {
    require File::Temp; require Config;
    my $stage = eval { File::Temp::tempdir(".tmp-init-XXXXXXXX", DIR => $base, CLEANUP => 0) };
    return undef unless defined $stage;
    my $marker = "$stage/.slots-tmp";
    my $ok = 0;
    if (sysopen(my $o, $marker, O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, 0600)) {
      $ok = (print {$o} "slots-tmp 1\n") && close($o);
    }
    $ok = 0 if $ENV{SLOTS_RUN_TEST_TMP_INIT_FAIL};
    kill "KILL", $$ if $ok && $ENV{SLOTS_RUN_TEST_TMP_INIT_CRASH};
    if ($ok) {
      my ($src, $dst) = ($stage, $root);
      my $rc = -1;
      if ($^O eq "darwin") { $rc = syscall(488, -2, $src, -2, $dst, 4) }
      elsif ($^O eq "linux") {
        my $arch = $Config::Config{archname};
        my $nr = $arch =~ /^x86_64/ ? 316 : $arch =~ /^(?:aarch64|arm64)/ ? 276 : undef;
        $rc = syscall($nr, -100, $src, -100, $dst, 1) if defined $nr;
      }
      $ok = $rc == 0;
    }
    unless ($ok) { unlink $marker; rmdir $stage }
  }
  my $r = managed_root($root, 0); return undef unless defined $r;
  my @s = lstat($r); return undef unless @s && $s[4] == $<;
  my $marker = "$r/.slots-tmp";
  my @m = lstat($marker); return undef unless @m && -f _ && !-l _ && $m[4] == $<;
  sysopen(my $i, $marker, O_RDONLY|O_NOFOLLOW) or return undef;
  my @is = stat($i); return undef unless @is && $is[0] == $m[0] && $is[1] == $m[1];
  local $/; my $v = <$i>; close $i;
  return undef unless defined($v) && $v eq "slots-tmp 1\n";
  sysopen(my $rd, $r, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or return undef;
  my @rd = stat($rd); return undef unless @rd && $rd[0] == $s[0] && $rd[1] == $s[1];
  return undef unless chmod 0700, $rd;
  return $r;
}
sub tmp_name { defined($_[0]) && $_[0] =~ /\A(?:local-[2-9a-kmnp-z]{24}|term_[2-9a-kmnp-z]{10})\z/ }
sub tmp_lock {
  my ($p, $create) = @_;
  my $flags = O_RDWR|O_NOFOLLOW|O_NONBLOCK | ($create ? O_CREAT : 0);
  sysopen(my $f, $p, $flags, 0600) or return undef;
  my @a = stat($f); my @b = lstat($p);
  return undef unless @a && @b && -f _ && !-l _ && $a[0] == $b[0] && $a[1] == $b[1] && $a[4] == $<;
  return undef unless flock($f, LOCK_EX|LOCK_NB);
  return undef unless fcntl($f, F_SETFD, 0);
  return $f;
}
# Walk without following links; stop on a young entry or a different device.
sub tmp_walk {
  my ($p, $dev, $cut, $dirs, $repairs) = @_;
  if (defined $ENV{SLOTS_RUN_TEST_TMP_WALK_LOG} && length $ENV{SLOTS_RUN_TEST_TMP_WALK_LOG}) {
    if (open(my $log, ">>", $ENV{SLOTS_RUN_TEST_TMP_WALK_LOG})) { print {$log} "x\n"; close $log }
  }
  my @s = lstat($p); return 0 unless @s;
  return 0 if defined($cut) && $s[9] > $cut;
  return 1 unless -d _ && !-l _;
  return 0 if $s[0] != $dev;
  return 0 if defined($ENV{SLOTS_RUN_TEST_FOREIGN_DEV}) && length($ENV{SLOTS_RUN_TEST_FOREIGN_DEV}) && $p =~ m{/\Q$ENV{SLOTS_RUN_TEST_FOREIGN_DEV}\E\z};
  # Repair owned restrictive directories before trying to traverse them.
  if (($s[2] & 0700) != 0700) {
    return 0 unless $s[4] == $<;
    my @before = lstat($p); return 0 unless @before && -d _ && !-l _ && $before[0] == $s[0] && $before[1] == $s[1];
    my $mode = ($s[2] & 07777)|0700;
    my $changed = $^O eq "darwin" ? system("/bin/chmod", "-h", sprintf("%04o", $mode), $p) == 0
      : $^O eq "linux" ? syscall(452, -100, $p, $mode, 0x100) == 0 : 0;
    if (!$changed && $^O eq "linux") {
      # An O_PATH descriptor pins the checked directory even on kernels without fchmodat2.
      if (sysopen(my $dh, $p, 0x200000|O_NOFOLLOW)) {
        my @v = stat($dh);
        $changed = chmod($mode, "/proc/self/fd/" . fileno($dh)) if @v && -d _ && $v[0] == $s[0] && $v[1] == $s[1];
      }
    }
    return 0 unless $changed;
    push @$repairs, [$p, $s[0], $s[1], $s[2] & 07777];
    my @after = lstat($p); return 0 unless @after && -d _ && !-l _ && $after[0] == $s[0] && $after[1] == $s[1];
  }
  opendir(my $d, $p) or return 0;
  my @ds = stat($d); unless (@ds && $ds[0] == $s[0] && $ds[1] == $s[1]) { closedir $d; return 0 }
  while (defined(my $e = readdir($d))) {
    next if $e eq "." || $e eq "..";
    unless (tmp_walk("$p/$e", $dev, $cut, $dirs, $repairs)) { closedir $d; return 0 }
  }
  closedir $d; push @$dirs, $p; return 1;
}
sub tmp_drop {
  my ($r, $name, $age) = @_;
  return unless tmp_name($name);
  my $p = "$r/$name"; my $lock = "$p.flock";
  my @f = lstat($lock); my $held;
  if (@f) { return unless -f _ && !-l _; $held = tmp_lock($lock, 0); return unless $held }
  my @s = lstat($p);
  return if @s && (!-d _ || -l _);
  return unless @s || @f;
  my @root = lstat($r); return unless @root;
  my $cut = time - 86400;
  return if $age && @f && $f[9] > $cut;
  my (@dirs, @repairs);
  if (@s) {
    my $removed = eval {
      tmp_walk($p, $root[0], $age ? $cut : undef, \@dirs, \@repairs) or die "walk\n";
      @dirs = ();
      tmp_walk($p, $root[0], $age ? $cut : undef, \@dirs, \@repairs) or die "walk\n";
      if (@f) { my @again = lstat($lock); die "lock\n" unless @again && -f _ && !-l _ && $again[0] == $f[0] && $again[1] == $f[1]; die "young\n" if $age && $again[9] > $cut }
      for my $d (@dirs) {
        my @v = lstat($d); die "path\n" unless @v && -d _ && !-l _;
        sysopen(my $dh, $d, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or die "open\n";
        my @a = stat($dh); die "identity\n" unless @a && $a[0] == $v[0] && $a[1] == $v[1];
        my $mode = $v[2] & 07777;
        if (($mode & 0700) != 0700) {
          chmod($mode|0700, $dh) or die "chmod\n";
          push @repairs, [$d, $v[0], $v[1], $mode];
        }
      }
      system("rm", "-rf", "--", $p) == 0 or die "remove\n";
      1;
    };
    unless ($removed) {
      # Descendants first, so restored parents never prevent access to children.
      for my $repair (reverse @repairs) {
        my ($d, $dev, $ino, $mode) = @$repair;
        my @v = lstat($d); next unless @v && -d _ && !-l _ && $v[0] == $dev && $v[1] == $ino;
        next unless sysopen(my $dh, $d, O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
        my @a = stat($dh); next unless @a && $a[0] == $dev && $a[1] == $ino;
        chmod($mode, $dh);
      }
      return;
    }
  }
  unlink $lock if @f;
}
if ($mode eq "tmpinit") { exit(defined(tmp_root($ARGV[0])) ? 0 : 1) }
if ($mode eq "tmpcreate") {
  my ($root, $name) = @ARGV; my $r = tmp_root($root); exit 1 unless defined($r) && tmp_name($name);
  sysopen(my $f, "$r/$name.flock", O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW, 0600) or exit 1;
  exit(close($f) ? 0 : 1);
}
if ($mode eq "tmpcancel") {
  my $r = tmp_root($ARGV[0]); my $n = $ARGV[1];
  if (defined($r) && tmp_name($n)) { my $p = "$r/$n.flock"; my $f = tmp_lock($p, 0); unlink $p if $f }
  exit 0;
}
if ($mode eq "tmprm") { my $r = tmp_root($ARGV[0]); tmp_drop($r, $ARGV[1], 0) if defined $r; exit 0 }
if ($mode eq "tmpsweep") {
  my $r = tmp_root($ARGV[0]); exit 0 unless defined $r;
  my $s = tmp_lock("$r/.sweep.flock", 1); exit 0 unless $s;
  my %names;
  for my $e (list_dir($r)) { $e =~ s/\.flock\z//; $names{$e} = 1 if tmp_name($e) && $e ne ($ARGV[1] // "") }
  tmp_drop($r, $_, 1) for keys %names;
  exit 0;
}

if ($mode eq "lock") {
  my $n = @ARGV ? $ARGV[0] : 9;
  open(my $f, ">&=", $n) or do { print STDERR "fd $n: $!\n"; exit 1 };
  flock($f, LOCK_EX) or do { print STDERR "flock: $!\n"; exit 1 };
  # With a path (the input lock): it must still be the file at that path, and a cleaner fence in it (exit 3) means the copy was already removed.
  # A third argument plain (the mirror lock) skips the fence check: that file is always empty.
  if (defined $ARGV[1]) {
    my @a = stat($f); my @b = lstat($ARGV[1]);
    unless (@a && @b && !-l _ && -f _ && $a[0] == $b[0] && $a[1] == $b[1]) { print STDERR "the lock file was replaced\n"; exit 1 }
    exit 3 if $a[7] > 0 && !(defined $ARGV[2] && $ARGV[2] eq "plain");
  }
  exit 0;
}
if ($mode eq "nolink") {
  # nolink <path> [1 to accept the temp directories]: exit 0 when no existing component of the path is a link (a missing tail is fine), 1 otherwise.
  exit(defined(checked_path($ARGV[0], $ARGV[1] ? 1 : 0, 1)) ? 0 : 1);
}
if ($mode eq "takeover") {
  # takeover <legacy lock directory>: see take_lock; the exit code is its result.
  exit take_lock($ARGV[0]);
}
if ($mode eq "reap") {
  # reap <work folder> <own key> <1 to reap other keys too> [<minimum free bytes> [reclaim [cache]]]: drops the expired unreturned markers of this key and, for
  # every other checkout key whose mirror (or the metadata left from a cut-short removal) is 8 days old, removes it. A key is touched only under the
  # same non-blocking flock as the runner and its legacy directory lock, held until the end of the removal; an active, ambiguous or unreturned key is
  # skipped without waiting. With a positive minimum, and only when `df` shows less free space than that on the volume of the work folder, a second pass
  # removes the remaining mirrors without the 8-day age, least recently used first (the mtime every run refreshes), re-reading `df` before each removal
  # and stopping once enough is free; every other guard above still holds, and a key with any unreturned marker, old or not, is kept whole. In that low-space
  # state (or whenever `reclaim` is given) the age pass keeps marked keys whole too, and every removal stays on the volume of the work folder (a mirror holding another
  # mount is skipped). Without `df` readings nothing is removed early. With `reclaim` it prints `<result> <removed> <freed-kb>`.
  # With `cache` (the reclaim of the host entry) there is no age pass: a short disk first clears the Go cache of Slots, unless a build holds it, and then
  # takes mirrors until enough is free; after a clear the line ends with ` <free-kb before> <free-kb after>`. A sweep (no `reclaim`) takes no mirror for
  # space while that cache exists.
  my ($base, $own, $others, $minfree, $reclaim, $cache) = @ARGV;
  $own = "" unless defined $own;
  my $min = (defined $minfree && $minfree =~ /\A[0-9]{1,15}\z/) ? 0 + $minfree : 0;
  my ($removed, $failed, $cleared, $free0) = (0, 0, 0, undef);
  my $report = sub {
    return unless $reclaim;
    my ($freed) = (0);
    my $after = $min ? $_[0]->() : undef;
    $freed = int(($after - $free0) / 1024) if defined $after && defined $free0 && $after > $free0;
    my $res = $min && !defined $free0 ? "skipped-df" : $removed || $cleared ? "ok" : $failed ? "failed" : "nothing";
    my $space = $cleared && defined $after ? " " . int($free0 / 1024) . " " . int($after / 1024) : "";
    print "$res $removed $freed$space\n";
  };
  # The work folder must be a real directory; a link there means nothing here is ours to remove.
  $base = managed_root($base, 0);
  unless (defined $base) { print "nothing 0 0\n" if $reclaim; exit 0 }
  # Free bytes of the volume of the work folder from `df -Pk`, or undef when it cannot be read.
  my $free = sub {
    my $pid = open(my $p, "-|", "df", "-Pk", $base) or return undef;
    my @lines = <$p>;
    # A df that failed may still have printed a plausible row: only a clean exit is believed.
    return undef unless close($p);
    for my $l (reverse @lines) { return $1 * 1024 if $l =~ /\A.*?\s+\d+\s+\d+\s+(\d+)\s+\d+%\s+\S/ }
    return undef;
  };
  $free0 = $min ? $free->() : undef;
  my $guard = $min && ($reclaim || (defined $free0 && $free0 < $min)) ? 1 : 0;
  my $now = time; my $age = 8 * 86400;
  my $old = sub { my @s = lstat($_[0]); return (@s && $now - $s[9] >= $age) ? 1 : 0 };
  my $isdir = sub { return (-d $_[0] && !-l $_[0]) ? 1 : 0 };
  my $names = sub { return list_dir($base) };
  my $marks = sub { my $k = $_[0]; return grep { /\A\Q$k\E\.unreturned\.[a-z0-9]+\z/ } $names->() };
  # The markers of the current key expire as released, except while space is short: then they stay for the next low-space pass, like every other marker.
  for my $mk (length $own && !$guard ? $marks->($own) : ()) { unlink "$base/$mk" if $old->("$base/$mk") }
  unless ($others) { $report->($free); exit 0 }
  my @art = qw(hash manifest snap tgz new new.raw);
  my $bdev = (stat $base)[0];
  my $foreign = $ENV{SLOTS_RUN_TEST_FOREIGN_DEV};
  # Whether the whole tree lives on the volume of the work folder: walked without following links, any directory on another device (a nested mount) says no.
  my $one_volume; $one_volume = sub {
    my @s = lstat($_[0]); return 0 unless @s;
    return 0 if defined $bdev && $s[0] != $bdev;
    if (-d _ && !-l _) {
      return 0 if defined $foreign && length $foreign && $_[0] =~ m{/\Q$foreign\E\z};
      opendir(my $d, $_[0]) or return 0;
      my @e = grep { $_ ne "." && $_ ne ".." } readdir $d; closedir $d;
      for my $e (@e) { return 0 unless $one_volume->("$_[0]/$e") }
    }
    return 1;
  };
  my %keys;
  for my $n ($names->()) { $keys{$1} = 1 if $n =~ /\A([0-9a-f]{16}(?:-git)?)(?:\.(?:hash|manifest|snap|tgz|new|new\.raw|unreturned\.[a-z0-9]+))?\z/ }
  # take <key> <plan>: under the flock and legacy lock of the key, removes what the plan names, planned again under the locks. Returns 1 when its mirror went.
  my $take = sub {
    my ($key, $plan, $enough) = @_;
    my $dir = "$base/$key";
    my @first = $plan->(); return 0 unless @first;
    # The lock file is opened without following a link and must be the very file at its path; the lock stays on the open file, which the
    # removal below inherits (close-on-exec off), so it is held until the removal ends even if this process is killed first.
    # O_NONBLOCK: a pipe or device put at the path must never hold this scan; it is refused after the open, by what the open file is.
    sysopen(my $f, "$dir.flock", O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK) or return 0;
    my @fs = stat($f); return 0 unless @fs && -f _;
    my @fl = lstat("$dir.flock");
    return 0 unless @fl && -f _ && !-l _ && $fs[0] == $fl[0] && $fs[1] == $fl[1];
    fcntl($f, F_SETFD, 0);
    flock($f, LOCK_EX | LOCK_NB) or return 0;
    my $lk = "$dir.lock";
    unless (mkdir $lk) {
      # Only the lock directory of a dead runner of this version (a real directory with just the marker) is taken over.
      return 0 unless take_lock($lk) == 0;
      mkdir $lk or return 0;
    }
    if (sysopen(my $o, "$lk/flock-owner", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW)) { close $o }
    my $gone = 0;
    my @go = $plan->();
    # Low on space: a mirror that holds another mount goes whole or not at all, decided before any of its metadata is touched.
    @go = () if $guard && (grep { $_ eq $dir } @go) && !$one_volume->($dir);
    # A pressure removal reads the free space once more under the locks, after the walk and right before the deletion: space freed meanwhile by another pass means this mirror stays.
    @go = () if $enough && (grep { $_ eq $dir } @go) && $enough->();
    for my $p (@go) {
      # A mirror counts as removed only when rm succeeded and nothing of it is left; a failed or partial removal is counted as a failure.
      if ($p eq $dir) { my $rc = system("rm", "-rf", "--", $dir); if ($rc == 0 && !-e $dir && !-l $dir) { $gone = 1 } else { $failed++; last } } else { unlink $p }
    }
    unlink "$lk/flock-owner"; rmdir $lk;
    return $gone;
  };
  for my $key ($cache ? () : sort keys %keys) {
    next if $key eq $own;
    my $dir = "$base/$key";
    # What may go now, in removal order; empty when the key is active-looking, unreturned or not old enough.
    my $plan = sub {
      return () if $guard ? scalar($marks->($key)) : grep { !$old->("$base/$_") } $marks->($key);
      my @dead = map { "$base/$_" } $marks->($key);
      my @side = map { "$dir.$_" } grep { -e "$dir.$_" || -l "$dir.$_" } @art;
      if ($isdir->($dir)) {
        return () unless $old->($dir);
        return ((grep { /\.(?:hash|manifest)$/ } @side), $dir, (grep { !/\.(?:hash|manifest)$/ } @side), @dead);
      }
      return () if -e $dir || -l $dir;
      return ((grep { $old->($_) } @side), @dead);
    };
    $removed += $take->($key, $plan);
  }
  # Pressure pass: still short of free space, so mirrors go oldest-used first whatever their age, until enough is free.
  # One pressure pass per work folder at a time: a second one (the reclaim of the host entry next to the sweep of a runner) leaves the work to the first, which is already
  # freeing space, instead of deleting the next mirror on a reading taken before the first removal. The lock is held to the end, also by the removal child if this process is killed.
  my $pressure;
  if ($min && defined $free0 && $free0 < $min && ($reclaim || !$isdir->("$base/.gocache"))) {
    my $pf;
    if (sysopen($pf, "$base/.pressure.flock", O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK)) {
      my @a = stat($pf); my @b = lstat("$base/.pressure.flock");
      if (@a && @b && -f _ && !-l _ && $a[0] == $b[0] && $a[1] == $b[1]) { fcntl($pf, F_SETFD, 0); $pressure = $pf if flock($pf, LOCK_EX | LOCK_NB) }
    }
  }
  if ($pressure && $cache) {
    my $go = "$base/.gocache";
    my $now_free = $free->();
    if (defined $now_free && $now_free < $min && $isdir->($go)) {
      # Held exclusively until the removal ends, and by rm itself should this process be killed first.
      my $lock = gocache_lock($base, LOCK_EX | LOCK_NB);
      if ($lock && $one_volume->($go)) {
        if (system("rm", "-rf", "--", $go) == 0 && !-e $go && !-l $go) { $cleared = 1 } else { $failed++ }
      }
    }
  }
  if ($pressure) {
    my @left = sort { $a->[1] <=> $b->[1] || $a->[0] cmp $b->[0] }
      map { my @s = lstat("$base/$_"); [$_, $s[9]] } grep { $_ ne $own && $isdir->("$base/$_") && !$marks->($_) } sort keys %keys;
    for my $c (@left) {
      my $key = $c->[0];
      my $now_free = $free->(); last if !defined $now_free || $now_free >= $min;
      my $dir = "$base/$key";
      my $plan = sub {
        return () if $marks->($key) || !$isdir->($dir);
        my @side = map { "$dir.$_" } grep { -e "$dir.$_" || -l "$dir.$_" } @art;
        return ((grep { /\.(?:hash|manifest)$/ } @side), $dir, (grep { !/\.(?:hash|manifest)$/ } @side));
      };
      $removed += $take->($key, $plan, sub { my $f = $free->(); return (!defined $f || $f >= $min) ? 1 : 0 });
    }
  }
  $report->($free);
  exit 0;
}
if ($mode eq "sweep") {
  # sweep <transfer folder> <returns folder> <current attempt>: removes sets nobody can still be using. A set is old by its newest
  # entry, measured again just before it goes. Only managed names that are real folders (or, for the old protocol, plain files) match.
  my ($ud, $rd, $cur) = @ARGV;
  # Each fixed folder must be a real directory (the temp directory may be an alias); a link or a missing folder is left alone, and every
  # path below is built from the resolved folder.
  $ud = managed_root($ud, 1); $rd = managed_root($rd, 0);
  my $now = time;
  my $newest; $newest = sub {
    my @s = lstat($_[0]); return 0 unless @s;
    my $n = $s[9];
    if (-d _ && !-l _ && opendir(my $d, $_[0])) {
      my @e = grep { $_ ne "." && $_ ne ".." } readdir $d; closedir $d;
      for my $e (@e) { my $c = $newest->("$_[0]/$e"); $n = $c if $c > $n }
    }
    return $n;
  };
  my $list = sub { return defined $_[0] ? list_dir($_[0]) : () };
  my $drop = sub { my ($p, $ttl) = @_; return unless -d $p && !-l $p; return if $now - $newest->($p) < $ttl; return if $now - $newest->($p) < $ttl; system("rm", "-rf", "--", $p) };
  # Terminal ids are 10 characters of the alphabet the wrapper draws from; nothing else matches.
  my $tid = "term_[2-9a-kmnp-z]{10}";
  for my $e ($list->($ud)) { $drop->("$ud/$e", 2 * 86400) if $e =~ /\Abb-slots-u-$tid\z/ && $e ne "bb-slots-u-$cur" }
  for my $e ($list->($rd)) { $drop->("$rd/$e", 8 * 86400) if $e =~ /\A$tid\z/ && $e ne $cur }
  # The names of the old protocol: bb-slots-<id>.b64.part.<n>, .in.b64 and the .ret.* files of the result (meta, del, numbered parts, and what
  # an interrupted pack leaves: info, list, delraw, tar, tgz, p.<letters>).
  my %set;
  for my $e ($list->($ud)) { push @{$set{$1}}, "$ud/$e" if $e =~ /\Abb-slots-($tid)\.(?:b64\.part\.[0-9]+|in\.b64|ret\.(?:meta|meta\.tmp|del|delraw|info|list|tar|tgz|[0-9]+|p\.[a-z]+))\z/ && -f "$ud/$e" && !-l "$ud/$e" }
  for my $id (sort keys %set) {
    my $young = sub { return scalar grep { my @s = lstat($_); @s && $now - $s[9] < 8 * 86400 } @{$set{$id}} };
    next if $young->() || $young->();
    unlink @{$set{$id}};
  }
  exit 0;
}
if ($mode eq "ilist") {
  while (my $l = <STDIN>) { chomp $l; exit 1 if $l !~ m{^in(/|$)} || $l =~ m{(^|/)\.\.(/|$)}; }
  exit 0;
}
if ($mode eq "execsup") {
  # execsup <registration id> <wrapper pid> <status file> <command>: a registered local run. This process leads a group of its own and writes
  # the proof of that group; then it runs the command as its child and stays beside it. It relays the status of the command (or the
  # signal that ended it), and if the wrapper disappears it ends this group, for a SIGKILL of the own group of the wrapper reaches
  # neither this group nor the command. It only ever signals the group it leads.
  my ($reg, $wrapper, $status) = (shift @ARGV, shift @ARGV, shift @ARGV);
  my %num = (HUP => 1, INT => 2, QUIT => 3, TERM => 15);
  my $got = "";
  $SIG{$_} = sub { $got ||= $_[0] } for keys %num;
  # A wrapper that is already gone started nothing, and nothing is started for it.
  exit 1 unless defined $wrapper && $wrapper =~ /^[0-9]+$/ && getppid() == $wrapper;
  setpgrp(0, 0);
  exit 1 unless getpgrp(0) == $$;
  my $failure = "";
  if ($reg =~ /^reg-[a-z0-9]{24}$/) { eval {
    local $ENV{LC_ALL} = "C"; local $ENV{TZ} = "UTC"; # the host reads these start times as UTC
    my $lstart = sub { my $s = `ps -o lstart= -p $_[0] 2>/dev/null`; $s =~ s/^\s+|\s+$//g; $s =~ s/\s+/ /g; die "ps\n" unless length $s; $s };
    my $base = "$ENV{HOME}/.bb-slots"; my $runs = "$base/runs";
    mkdir $base, 0700; mkdir $runs, 0700; die "runs-dir\n" unless -d $runs;
    my $json = sprintf("{\"regId\":\"%s\",\"uid\":%d,\"leaderPid\":%d,\"leaderStart\":\"%s\",\"pgid\":%d,\"launcherPid\":%d,\"launcherStart\":\"%s\",\"createdAt\":%d}", $reg, $<, $$, $lstart->($$), $$, $wrapper, $lstart->($wrapper), time() * 1000);
    open(my $o, ">", "$runs/$reg.json.tmp") or die "write\n"; print {$o} $json or die "write\n"; close $o or die "write\n";
    rename "$runs/$reg.json.tmp", "$runs/$reg.json" or die "write\n";
  }; if ($@) { $failure = $@ =~ /^(ps|runs-dir|write)\n/ ? $1 : "other"; } }
  if (defined $status && open(my $sf, ">", "$status.tmp")) {
    my $status_ok = print {$sf} ($failure || "ok"), "\n";
    my $status_closed = close $sf;
    my $published = $status_ok && $status_closed && rename("$status.tmp", $status);
    if ($failure && $published) {
      require Time::HiRes;
      my $end = Time::HiRes::time() + 8;
      while (!-e "$status.done" && Time::HiRes::time() < $end && !$got && getppid() == $wrapper) { Time::HiRes::sleep(0.05); }
      exit 1 if getppid() != $wrapper;
    }
  }
  exit 130 if $got; # interrupted before the command started
  my $pid = fork();
  if (!defined $pid) { print STDERR "slots-run: cannot run ", safe_command($ARGV[0]), ": $!\n"; exit 127; }
  if (!$pid) {
    $SIG{$_} = "DEFAULT" for keys %num;
    { no warnings; exec { $ARGV[0] } @ARGV; }
    print STDERR "slots-run: cannot run ", safe_command($ARGV[0]), ": $!\n"; exit 127;
  }
  # A signal that landed while the command was being forked may have missed it: pass it on once.
  kill $got, $pid if $got;
  my ($lost, $st) = (0, undef);
  until (defined $st) {
    my $r = eval { local $SIG{ALRM} = sub { die "tick\n" }; alarm 1; my $w = waitpid($pid, 0); $st = $? if $w == $pid; alarm 0; $w };
    alarm 0;
    $st = 255 << 8 if defined $r && $r < 0;
    next if defined $st;
    next unless getppid() != $wrapper;
    # The wrapper is gone: the command must not go on without it. Ask, then insist.
    if (!$lost) { $lost = time; kill "-TERM", $$; } elsif (time - $lost >= 3) { kill "-KILL", $$; }
  }
  kill "-KILL", $$ if $lost;
  my $sig = $st & 127;
  if ($sig) { $SIG{$_} = "DEFAULT" for keys %num; kill $sig, $$; sleep 1; exit 128 + $sig; }
  exit($st >> 8);
}
if ($mode eq "exec" || $mode eq "execreg" || $mode eq "postcancel") {
  # exec <command> | execreg <registration id> <command>: the supervisor of a remote command. It leads a group of its own, apart from the
  # group of the runner, so the KILL that closes a terminal does not reach it, and it holds the mirror lock (fd 9), which the command does
  # not get. Without a cancel it ends with the command. A canceled run (a signal, or the runner is gone) is different: it lists every
  # process of the run before any of them is signaled, follows them into other groups, ends them, and stays while one of them lives. A
  # process that left the group and lost its parent before the cancel cannot be attributed to the run.
  my ($reg, $seed) = $mode eq "postcancel" ? splice(@ARGV, 0, 2) : ($mode eq "execreg" ? shift @ARGV : "", 0);
  my %num = (HUP => 1, INT => 2, QUIT => 3, TERM => 15);
  my $got = "";
  $SIG{$_} = sub { $got ||= $_[0] } for keys %num;
  $SIG{CHLD} = sub { }; # only wakes the wait below
  # A runner that is already gone started nothing, and nothing is started for it.
  my $runner = getppid();
  exit 1 if $runner == 1 && $mode ne "postcancel";
  setpgrp(0, 0);
  # A failure to write the proof just leaves the run unregistered; the command still runs.
  my ($proof, $file) = ("", "");
  my $publish = sub {
    open(my $o, ">", "$file.tmp") or return 0; print {$o} $_[0] or return 0; close $o or return 0;
    return rename("$file.tmp", $file);
  };
  if ($mode eq "postcancel" && $reg =~ /^reg-[a-z0-9]{24}$/) {
    $file = "$ENV{HOME}/.bb-slots/runs/$reg.json";
    if (open(my $f, "<", $file)) { local $/; $proof = <$f> || ""; close $f; $proof =~ s/,"survivors":\[.*\]}/}/; }
  }
  if ($mode ne "postcancel" && $reg =~ /^reg-[a-z0-9]{24}$/) { eval {
    local $ENV{LC_ALL} = "C"; local $ENV{TZ} = "UTC"; # the host reads these start times as UTC
    my $lstart = sub { my $s = `ps -o lstart= -p $_[0] 2>/dev/null`; $s =~ s/^\s+|\s+$//g; $s =~ s/\s+/ /g; die "no start\n" unless length $s; $s };
    my $base = "$ENV{HOME}/.bb-slots"; my $runs = "$base/runs";
    mkdir $base, 0700; mkdir $runs, 0700;
    my $json = sprintf("{\"regId\":\"%s\",\"uid\":%d,\"leaderPid\":%d,\"leaderStart\":\"%s\",\"pgid\":%d,\"launcherPid\":%d,\"launcherStart\":\"%s\",\"createdAt\":%d}", $reg, $<, $$, $lstart->($$), getpgrp(0), $runner, $lstart->($runner), time() * 1000);
    $file = "$runs/$reg.json";
    $proof = $json if $publish->($json);
  }; }
  $ENV{GIT_PAGER} = "cat" unless exists $ENV{GIT_PAGER};
  $ENV{PAGER} = "cat" unless exists $ENV{PAGER};
  # A remote command builds Go into the Slots cache, which the reclaim clears only while nobody holds this shared lock. The command
  # inherits the lock, so a build left in the background keeps it. Without the lock the environment stays as it was.
  my $gocache;
  if ($mode ne "postcancel") {
    my $work = managed_root("$ENV{HOME}/.bb-slots/work", 0);
    $gocache = gocache_lock($work, LOCK_SH) if defined $work;
    $ENV{GOCACHE} = "$work/.gocache" if $gocache;
  }
  exit 130 if $got; # canceled before the command started
  require POSIX; require Time::HiRes;
  my $pid = $mode eq "postcancel" ? -1 : fork();
  if (!defined $pid) { print STDERR "slots-run: cannot run ", safe_command($ARGV[0]), ": $!\n"; exit 127; }
  if (!$pid) {
    $SIG{$_} = "DEFAULT" for keys %num, "CHLD";
    POSIX::close(9);
    { no warnings; exec { $ARGV[0] } @ARGV; }
    print STDERR "slots-run: cannot run ", safe_command($ARGV[0]), ": $!\n"; exit 127;
  }
  # The live processes of this user as pid => [ppid, pgid, start]; undef when the table cannot be read.
  my $table = sub {
    local $ENV{LC_ALL} = "C"; local $ENV{TZ} = "UTC";
    my $ps = open(my $h, "-|", "ps", "-U", $<, "-o", "pid=,ppid=,pgid=,sess=,stat=,lstart=") or return undef;
    my %rows;
    while (my $l = <$h>) {
      my ($p, $up, $group, $sess, $state, @start) = split " ", $l;
      $rows{$p} = [$up, $group, "@start", $sess] if @start == 5 && $p != $ps && $state !~ /^Z/;
    }
    close $h or return undef;
    return undef unless $rows{$$};
    if ($mode eq "postcancel") {
      # This process stays in the session of the runner, so its own row names that session. Only the original group needs the check.
      if ($^O eq "darwin") {
        # Darwin ps exposes sess as a redacted kernel pointer on recent macOS; getsid(2) returns the numeric ID (310 is SYS_getsid).
        # A disappearing PID is an incomplete reading: preserve the identities and retry the scan.
        for my $p ($$, grep { $rows{$_}[1] == $seed } keys %rows) {
          my $sid = syscall(310, 0 + $p);
          return undef if $sid <= 1;
          $rows{$p}[3] = $sid;
        }
      }
      return undef unless $rows{$$}[3] =~ /^[0-9]+$/ && $rows{$$}[3] > 1;
    }
    return \%rows;
  };
  # %run: the verified processes of the run as pid => start. %led: the groups that one of them led and that still have members.
  my ($st, $deadline, %run, %led);
  if ($mode eq "postcancel") { $st = 0; $got = "TERM"; }
  my $recorded = "";
  while (1) {
    if (!defined $st) {
      my $w = waitpid($pid, POSIX::WNOHANG());
      if ($w == $pid) { $st = $?; } elsif ($w < 0) { $st = 255 << 8; }
    }
    if (!$got && getppid() == $runner) {
      last if defined $st;
      select(undef, undef, undef, 0.2);
      next;
    }
    # A table that cannot be read verifies nothing: keep the lock and what is recorded, signal nothing, and read again.
    if ($mode eq "postcancel" && ($seed !~ /^[0-9]+$/ || $seed <= 1)) { select(undef, undef, undef, 1); next; }
    if (my $rows = $table->()) {
      for my $p (keys %run) { delete $run{$p} unless $rows->{$p} && $rows->{$p}[2] eq $run{$p}; }
      my %live = map { $_->[1] => 1 } values %$rows;
      delete @led{ grep { !$live{$_} } keys %led };
      for (my $more = 1; $more;) {
        $more = 0;
        $led{$_} = 1 for grep { $rows->{$_}[1] == $_ } keys %run;
        for my $p (keys %$rows) {
          my ($up, $group, $start) = @{ $rows->{$p} };
          # A direct child is the command, wherever it moved itself (setsid).
          next if $p == $$ || $run{$p} || !($up == $$ || ($mode ne "postcancel" && $group == $$) || ($mode eq "postcancel" && $group == $seed && $rows->{$p}[3] == $rows->{$$}[3]) || $led{$group} || $run{$up});
          $run{$p} = $start; $more = 1;
        }
      }
      # A process in another group may lose its parent here; the proof keeps it, so that the orphan report can still find it.
      if ($proof) {
        my %by;
        for my $p (sort { $a <=> $b } keys %run) {
          my $group = $rows->{$p}[1];
          push @{ $by{$group} }, "{\"pid\":$p,\"start\":\"$run{$p}\"}" if $group != ($mode eq "postcancel" ? $seed : $$) && @{ $by{$group} || [] } < 64;
        }
        my @groups = sort { $a <=> $b } keys %by;
        splice(@groups, 7) if @groups > 7;
        my $list = join(",", map { "{\"pgid\":$_,\"members\":[" . join(",", @{ $by{$_} }) . "]}" } @groups);
        if ($list ne $recorded && $publish->(substr($proof, 0, -1) . ",\"survivors\":[$list]}")) { $recorded = $list; }
      }
      my %spare;
      if ($ENV{SLOTS_RUN_TEST_SPARE} && open(my $f, "<", $ENV{SLOTS_RUN_TEST_SPARE})) { %spare = map { $_ + 0 => 1 } <$f>; close $f; }
      # The signal of the cancel goes out once, so that a cleanup it starts is not interrupted; KILL follows after the grace.
      my @targets = grep { !$spare{$_} } keys %run;
      if (!defined $deadline) { kill $got || "TERM", @targets; $deadline = Time::HiRes::time() + ($ENV{SLOTS_RUN_TEST_GRACE} || 3); }
      elsif (Time::HiRes::time() >= $deadline) { kill "KILL", @targets; }
      last if defined $st && !%run;
    }
    select(undef, undef, undef, defined $deadline && Time::HiRes::time() < $deadline + 2 ? 0.1 : 1);
  }
  my $sig = $st & 127;
  if ($sig) { $SIG{$_} = "DEFAULT" for keys %num; kill $sig, $$; sleep 1; exit 128 + $sig; }
  exit($st >> 8);
}
sub safe_command { my ($word) = @_; return length($word) <= 64 && $word =~ m{\A[A-Za-z0-9._+/-]+\z} ? $word : "the command"; }
sub walk {
  my ($root, $cb, $clean, $active) = @_;
  my $rec; $rec = sub {
    my ($rel) = @_;
    my $dir = length $rel ? "$root/$rel" : $root;
    opendir(my $h, $dir) or return;
    my @n = sort grep { $_ ne "." && $_ ne ".." && $_ ne ".git" && ($_ ne "node_modules" || ($clean && -l "$dir/$_" && !$active->{length $rel ? "$rel/$_" : $_})) } readdir $h;
    closedir $h;
    for my $n (@n) {
      my $r = length $rel ? "$rel/$n" : $n;
      my $p = "$root/$r";
      if (-l $p) { $cb->($r, "l") }
      elsif (-d _) { $rec->($r); $cb->($r, "d") }
      elsif (-f _) { $cb->($r, "f") }
    }
  };
  $rec->("");
}
sub ent {
  my ($p, $t) = @_;
  if ($t eq "l") { my $l = readlink($p); return ("l", defined $l ? $l : "?") }
  my $h = eval { my $d = Digest::SHA->new(256); $d->addfile($p, "b"); $d->hexdigest };
  return ("f", defined $h ? $h : "?");
}
my ($m, $a2, $a3, $a4) = @ARGV;
if ($mode eq "snap") {
  open(my $o, ">", $a2) or die "$a2: $!\n"; binmode $o;
  walk($m, sub { my ($r, $t) = @_; return if $t eq "d"; my ($ty, $h) = ent("$m/$r", $t); print $o "$ty\0$h\0$r\0" });
  close $o or die "$a2: $!\n"; exit 0;
}
if ($mode eq "clean") {
  open(my $i, "<", $a2) or die "$a2: $!\n"; my %keep; while (<$i>) { chomp; $keep{$_} = 1 } close $i;
  my %active = map { $_ => 1 } split /\n/, ($a3 // "");
  walk($m, sub { my ($r, $t) = @_; if ($t eq "d") { rmdir "$m/$r" } elsif (!$keep{$r}) { unlink "$m/$r" } }, 1, \%active);
  exit 0;
}
if ($mode eq "marker") {
  open(my $fh, "<", $m) or exit 1; binmode $fh or exit 1;
  my $bytes = "";
  while (1) {
    my $n = sysread($fh, my $chunk, 8192);
    exit 1 unless defined $n;
    last if $n == 0;
    $bytes .= $chunk;
  }
  close($fh) or exit 1;
  my @attempts = grep { /^attempt=/ } split /\n/, $bytes, -1;
  if (@attempts == 1 && $attempts[0] =~ /\Aattempt=(term_[a-z0-9]{10})\z/) { print $1 }
  exit 0;
}
if ($mode eq "statusdiff") {
  my @records;
  for my $file ($m, $a2) {
    open(my $fh, "<", $file) or die "$file: $!\n"; binmode $fh;
    local $/ = "\0"; my %r;
    while (defined(my $v = <$fh>)) { chomp $v; my $key = $v; if (substr($v, 0, 2) =~ /[RC]/) { my $orig = <$fh>; if (defined $orig) { chomp $orig; $key .= " <- $orig" } } $r{$key} = 1 }
    push @records, \%r;
  }
  my @different = sort grep { !$records[0]{$_} || !$records[1]{$_} } keys %{ { %{$records[0]}, %{$records[1]} } };
  for my $v (@different[0 .. ($#different < 4 ? $#different : 4)]) { $v =~ s/[^[:print:]]/?/g; $v = substr($v, 0, 200); print STDERR "slots-run: differs: $v\n" }
  exit 0;
}
if ($mode eq "diff") {
  my ($ret, $max) = ($a3, $a4);
  my %old; open(my $i, "<", $a2) or die "$a2: $!\n"; binmode $i;
  { local $/ = "\0"; while (defined(my $ty = <$i>)) { my $h = <$i>; my $r = <$i>; last unless defined $r; chomp $ty; chomp $h; chomp $r; $old{$r} = [$ty, $h] } }
  close $i;
  my (@chg, %seen); my ($bytes, $dirty) = (0, 0);
  walk($m, sub { my ($r, $t) = @_; return if $t eq "d"; $seen{$r} = 1; my ($ty, $h) = ent("$m/$r", $t); my $o = $old{$r};
    if (!$o) { push @chg, $r } elsif ($o->[0] ne $ty || $o->[1] ne $h) { push @chg, $r; $dirty = 1 } });
  my @del = sort grep { !$seen{$_} } keys %old; $dirty = 1 if @del;
  my $dl = join("", map { "$_\0" } @del);
  for my $r (@chg) { my @s = lstat("$m/$r"); $bytes += $s[7] if @s && -f _ }
  $bytes += length $dl;
  my $status = (!@chg && !@del) ? "none" : $bytes > $max ? "skipped" : "changed";
  if ($status eq "changed") {
    open(my $l, ">", "$ret.list") or die "$ret.list: $!\n"; binmode $l; print $l map { "$_\0" } @chg; close $l or die;
    open(my $d, ">", "$ret.delraw") or die "$ret.delraw: $!\n"; binmode $d; print $d $dl; close $d or die;
  }
  open(my $n, ">", "$ret.info") or die "$ret.info: $!\n";
  print $n "status=$status\ncount=" . scalar(@chg) . "\nbytes=$bytes\ndelcount=" . scalar(@del) . "\ndelbytes=" . length($dl) . "\ndirty=$dirty\n"; close $n or die;
  exit 0;
}
# The carried inputs: a complete walk (hidden files, empty folders and links included) and a per-entry record, so a change of any kind shows.
sub iwalk {
  my ($root, $cb) = @_;
  my $rec; $rec = sub {
    my ($rel) = @_;
    my $dir = length $rel ? "$root/$rel" : $root;
    opendir(my $h, $dir) or die "opendir\n";
    my @n = sort grep { $_ ne "." && $_ ne ".." } readdir $h;
    closedir $h;
    for my $n (@n) {
      my $r = length $rel ? "$rel/$n" : $n; my $p = "$root/$r";
      my @s = lstat($p) or die "lstat\n";
      my $t = -l _ ? "l" : -d _ ? "d" : -f _ ? "f" : "o";
      $cb->($r, $t, $s[2] & 07777);
      $rec->($r) if $t eq "d";
    }
  };
  $rec->("");
}
sub ientry {
  my ($p, $t, $mode) = @_;
  if ($t eq "l") { my $l = readlink($p); return "l:" . (defined $l ? $l : "?") }
  if ($t eq "f") { my $h = eval { my $d = Digest::SHA->new(256); $d->addfile($p, "b"); $d->hexdigest }; return "f:" . (defined $h ? $h : "?") . ":$mode" }
  return "$t:$mode";
}
if ($mode eq "isnap") {
  my $n = 0;
  open(my $o, ">", $a2) or die "$a2: $!\n"; binmode $o;
  iwalk($m, sub { my ($r, $t, $mo) = @_; die "limit\n" if ++$n > 5000; print $o "$r\0", ientry("$m/$r", $t, $mo), "\0" });
  close $o or die "$a2: $!\n"; exit 0;
}
if ($mode eq "icheck") {
  my %old;
  my $res = eval {
    open(my $i, "<", $a2) or die "manifest\n"; binmode $i;
    { local $/ = "\0"; while (defined(my $r = <$i>)) { my $e = <$i>; die "manifest\n" unless defined $e; chomp $r; chomp $e; $old{$r} = $e } }
    close $i;
    my ($same, $n) = (1, 0);
    # The baseline never holds more than 5000 entries, so more than that now proves the command added some.
    iwalk($m, sub { my ($r, $t, $mo) = @_; die "over\n" if ++$n > 5000; my $e = ientry("$m/$r", $t, $mo); $same = 0 if !exists $old{$r} || $old{$r} ne $e; delete $old{$r} });
    $same = 0 if %old;
    $same;
  };
  $res = 0 if !defined $res && ($@ // "") eq "over\n";
  print !defined $res ? "unknown" : $res ? "same" : "changed", "\n"; exit 0;
}
# recover list | plan <key> | apply <key>: the explicit recovery of an unreturned mirror (README, "Recovering an unreturned mirror"). It works only under
# $HOME/.bb-slots and prints one JSON line. list and plan are read only: they take no lock and create nothing. apply takes the locks of the runner,
# saves what exists only in the mirror (and the result folders of the markers) into a new folder under ~/.bb-slots/recovery, verifies that folder, and
# only then removes the markers of the key; no file of the mirror or of a result folder is ever removed. The SLOTS_RUN_TEST_RECOVER_* variables
# are test hooks; the host entry starts this helper with HOME and PATH alone, so they cannot be set through it.
my $RC_QUIET = (defined $ENV{SLOTS_RUN_TEST_RECOVER_QUIET} && $ENV{SLOTS_RUN_TEST_RECOVER_QUIET} =~ /\A[0-9]{1,4}\z/) ? 0 + $ENV{SLOTS_RUN_TEST_RECOVER_QUIET} : 120;
my $RC_GAP = (defined $ENV{SLOTS_RUN_TEST_RECOVER_GAP} && $ENV{SLOTS_RUN_TEST_RECOVER_GAP} =~ /\A[0-9]{1,3}\z/) ? 0 + $ENV{SLOTS_RUN_TEST_RECOVER_GAP} : 5;
my $RC_MAX_BYTES = (defined $ENV{SLOTS_RUN_TEST_RECOVER_MAX} && $ENV{SLOTS_RUN_TEST_RECOVER_MAX} =~ /\A[0-9]{1,10}\z/) ? 0 + $ENV{SLOTS_RUN_TEST_RECOVER_MAX} : 2 * 1024 * 1024 * 1024;
my $RC_SPACE_MARGIN = 1024 * 1024 * 1024;
# The helper must end by itself before the host kills it at its bound; the removal phase starts only with this much of the bound left.
my $RC_BOUND = (defined $ENV{SLOTS_RUN_TEST_RECOVER_BOUND} && $ENV{SLOTS_RUN_TEST_RECOVER_BOUND} =~ /\A[0-9]{1,4}\z/) ? 0 + $ENV{SLOTS_RUN_TEST_RECOVER_BOUND} : 600;
my $RC_REMOVE_MARGIN = 30;
my $RC_MARKERS_MAX = 50;
my $RC_BACKUP;
sub rc_num { my ($v) = @_; my $x = 0 + $v; return bless \$x, "RcNum" }
sub rc_bool { my ($v) = @_; my $x = $v ? 1 : 0; return bless \$x, "RcBool" }
# Every string that leaves this helper holds printable ASCII only, so the output is bounded and never carries a control character.
sub rc_str { my ($s) = @_; $s = "" unless defined $s; $s =~ s/[^\x20-\x7e]/?/g; return $s }
sub rc_clip { my ($s, $n) = @_; $s = rc_str($s); return length($s) > $n ? substr($s, 0, $n) : $s }
# A lossless form for the lists written into the backup: a backslash is doubled and every byte outside printable ASCII is \xNN.
sub rc_q { my ($s) = @_; $s =~ s/\\/\\\\/g; $s =~ s/([^\x20-\x7e])/sprintf("\\x%02x", ord($1))/ge; return $s }
sub rc_js_s { my ($s) = @_; $s = rc_str($s); $s =~ s/([\\"])/\\$1/g; return "\"$s\"" }
sub rc_js {
  my ($v) = @_;
  return "null" unless defined $v;
  my $r = ref $v;
  return "[" . join(",", map { rc_js($_) } @$v) . "]" if $r eq "ARRAY";
  return "{" . join(",", map { rc_js_s($_) . ":" . rc_js($v->{$_}) } sort keys %$v) . "}" if $r eq "HASH";
  return $$v if $r eq "RcNum";
  return ($$v ? "true" : "false") if $r eq "RcBool";
  return rc_js_s($v);
}
sub rc_refuse { my ($code, $detail) = @_; return { result => "refused", code => $code, detail => rc_clip($detail, 300), backup => defined $RC_BACKUP ? rc_clip($RC_BACKUP, 300) : undef } }
sub rc_paths {
  my $h = $ENV{HOME};
  return { work => undef, ret => undef, rec => undef, home => undef } unless defined $h && length $h;
  my $hn = norm_path($h);
  return { work => undef, ret => undef, rec => undef, home => undef } unless defined $hn;
  return { home => $hn, work => managed_root("$hn/.bb-slots/work", 0), ret => managed_root("$hn/.bb-slots/returns", 0), rec => "$hn/.bb-slots/recovery" };
}
# The attempt a marker names: exactly one attempt= line of the shape the runner writes (the same rule as the marker mode), or undef.
sub rc_attempt {
  my ($p) = @_;
  open(my $fh, "<", $p) or return undef;
  binmode $fh;
  my ($bytes, $chunk) = ("", "");
  while (1) {
    my $n = sysread($fh, $chunk, 8192);
    return undef unless defined $n;
    last if $n == 0;
    $bytes .= $chunk;
    return undef if length($bytes) > 65536;
  }
  close $fh;
  my @a = grep { /^attempt=/ } split /\n/, $bytes, -1;
  return (@a == 1 && $a[0] =~ /\Aattempt=(term_[a-z0-9]{10})\z/) ? $1 : undef;
}
# The state of the result folder of an attempt, read the way the runner reads it before it refuses a run: none and packed (with every part) let a run
# through, everything else keeps the mirror. Returns the state and the lines of the summary.
sub rc_state {
  my ($w, $att) = @_;
  return ("missing", {}) unless defined $att && defined $w->{ret};
  my $ur = "$w->{ret}/$att/ret";
  my %m;
  if (open(my $f, "<", "$ur.meta")) {
    binmode $f;
    my $t = do { local $/; <$f> };
    close $f;
    $t = "" unless defined $t;
    for my $l (split /\n/, $t, -1) { push @{$m{$1}}, $2 if $l =~ /\A(status|parts|del|ended)=(.*)\z/ }
  }
  my $st = $m{status} // [];
  return ("missing", \%m) unless @$st;
  return ("unknown", \%m) if @$st > 1;
  my $s = $st->[0];
  return ("none", \%m) if $s eq "none";
  if ($s eq "packed") {
    my $pt = $m{parts} // [];
    return ("unreadable", \%m) unless @$pt == 1 && $pt->[0] =~ /\A[0-9]+\z/;
    for (my $i = 1; $i <= $pt->[0]; $i++) { return ("incomplete", \%m) unless -f "$ur.$i" }
    my $d = $m{del} // [];
    return ("incomplete", \%m) if @$d == 1 && $d->[0] eq "1" && !-f "$ur.del";
    return ("packed", \%m);
  }
  return ($s eq "skipped" || $s eq "failed") ? ($s, \%m) : ("unknown", \%m);
}
sub rc_marker {
  my ($w, $name, $now) = @_;
  my ($key, $nonce) = $name =~ /\A([0-9a-f]{16}(?:-git)?)\.unreturned\.([a-z0-9]+)\z/;
  my $p = "$w->{work}/$name";
  my %i = (name => $name, key => $key, nonce => $nonce, path => $p, state => "ignored", attempt => undef, expired => 0, regular => 0, link => 0, blocks => 0, age => 0, ended => undef, rdir => undef);
  my @l = lstat($p);
  return { %i, gone => 1 } unless @l;
  $i{link} = (-l _) ? 1 : 0;
  @i{qw(dev ino size mtime)} = @l[0, 1, 7, 9];
  $i{age} = $now - $l[9]; $i{age} = 0 if $i{age} < 0;
  $i{expired} = $i{age} >= 8 * 86400 ? 1 : 0;
  my @s = stat($p);
  $i{regular} = (@s && -f _) ? 1 : 0;
  return \%i unless $i{regular};
  $i{attempt} = rc_attempt($p);
  my ($state, $meta) = rc_state($w, $i{attempt});
  $i{state} = $state;
  if (defined $meta->{ended} && @{$meta->{ended}} == 1 && $meta->{ended}[0] =~ /\A[0-9]{1,12}\z/) { $i{ended} = 0 + $meta->{ended}[0] }
  $i{blocks} = (!$i{expired} && $state ne "none" && $state ne "packed") ? 1 : 0;
  if (defined $i{attempt} && defined $w->{ret}) { my $d = "$w->{ret}/$i{attempt}"; my @d = lstat($d); $i{rdir} = $d if @d && -d _ && !-l _ }
  return \%i;
}
sub rc_markers {
  my ($w, $key) = @_;
  return () unless defined $w->{work};
  my $now = time;
  my @names = sort grep { defined $key ? /\A\Q$key\E\.unreturned\.[a-z0-9]+\z/ : /\A[0-9a-f]{16}(?:-git)?\.unreturned\.[a-z0-9]+\z/ } list_dir($w->{work});
  return grep { !$_->{gone} } map { rc_marker($w, $_, $now) } @names;
}
sub rc_marker_view {
  my ($m) = @_;
  return { key => $m->{key}, nonce => rc_clip($m->{nonce}, 32), ageSeconds => rc_num($m->{age}), attempt => $m->{attempt}, state => $m->{state}, expired => rc_bool($m->{expired}), blocksRuns => rc_bool($m->{blocks}) };
}
# The scan of a mirror against its baseline (<key>.snap, written before the command ran) with the rules of the diff mode, but read only.
sub rc_load_snap {
  my ($p) = @_;
  my @l = lstat($p);
  return undef unless @l && -f _ && !-l _;
  open(my $i, "<", $p) or return undef;
  binmode $i;
  my %old; my $ok = 1;
  { local $/ = "\0";
    while (defined(my $ty = <$i>)) {
      my $h = <$i>; my $r = <$i>;
      unless (defined $r && $ty =~ /\0\z/ && $h =~ /\0\z/ && $r =~ /\0\z/) { $ok = 0; last }
      chomp $ty; chomp $h; chomp $r;
      unless (($ty eq "f" || $ty eq "l") && length $r) { $ok = 0; last }
      $old{$r} = [$ty, $h];
    }
  }
  close $i;
  return $ok ? \%old : undef;
}
sub rc_scan {
  my ($mirror, $old) = @_;
  my (@chg, %seen);
  walk($mirror, sub {
    my ($r, $t) = @_;
    return if $t eq "d";
    $seen{$r} = 1;
    my ($ty, $h) = ent("$mirror/$r", $t);
    my $o = $old->{$r};
    if (!$o || $o->[0] ne $ty || $o->[1] ne $h) { my @s = lstat("$mirror/$r"); push @chg, { path => $r, type => $ty, hash => $h, size => (@s && -f _ ? $s[7] : 0) } }
  });
  my @del = sort grep { !$seen{$_} } keys %$old;
  @chg = sort { $a->{path} cmp $b->{path} } @chg;
  return (\@chg, \@del);
}
# Bytes and files of a folder, links not followed; the last value is 1 when something could not be read.
sub rc_tree_size {
  my ($p) = @_;
  my ($bytes, $files, $bad) = (0, 0, 0);
  my $rec; $rec = sub {
    my ($d) = @_;
    opendir(my $h, $d) or do { $bad = 1; return };
    my @e = grep { $_ ne "." && $_ ne ".." } readdir $h; closedir $h;
    for my $e (@e) {
      my @s = lstat("$d/$e") or do { $bad = 1; next };
      if (-d _ && !-l _) { $rec->("$d/$e") } else { $bytes += $s[7] if -f _; $files++ }
    }
  };
  $rec->($p);
  return ($bytes, $files, $bad);
}
# The newest st_ctime (a user cannot set it back, mtime can be) over the mirror by the walk rules plus its directories, the result folders and the markers.
sub rc_newest_ctime {
  my ($mirror, $rdirs, $markers) = @_;
  my ($n, $bad) = (0, 0);
  # Fractional seconds: a write in the same second as an earlier newest change must still show as a different value.
  require Time::HiRes;
  my $see = sub { my @s = Time::HiRes::lstat($_[0]); if (@s) { $n = $s[10] if $s[10] > $n } else { $bad = 1 } };
  $see->($mirror);
  my $rec; $rec = sub {
    my ($dir, $all) = @_;
    opendir(my $h, $dir) or do { $bad = 1; return };
    my @e = grep { $_ ne "." && $_ ne ".." && ($all || ($_ ne ".git" && $_ ne "node_modules")) } readdir $h;
    closedir $h;
    for my $e (@e) {
      my @s = Time::HiRes::lstat("$dir/$e") or do { $bad = 1; next };
      $n = $s[10] if $s[10] > $n;
      $rec->("$dir/$e", $all) if -d _ && !-l _;
    }
  };
  $rec->($mirror, 0);
  for my $d (@$rdirs) { $see->($d); $rec->($d, 1) }
  $see->($_) for @$markers;
  return ($n, $bad);
}
# One listing of this users processes: any open file or working directory under one of the prefixes is a writer that may still be there.
# The listing is read as a stream, line by line, and never kept: on a busy desktop it is several MB, and only the helper bound limits it.
# Returns "clear", "hit" or "unknown" and a detail. An empty answer or a status other than 0 or 1 is "unknown"; status 1 with a listing is a normal answer.
sub rc_lsof {
  my (@prefix) = @_;
  my $pid = open(my $p, "-|", "lsof", "-n", "-P", "-w", "-u", $<, "-Fpfn");
  return ("unknown", "lsof could not be started") unless $pid;
  my ($cur, $hit, $lines, $bad, $procs, $files, $names, $open) = (0, undef, 0, 0, 0, 0, 0, 0);
  while (defined(my $l = <$p>)) {
    $lines++;
    chomp $l;
    # Only the three requested field kinds are valid: a process record, then its file records, each with a name.
    if ($l =~ /\Ap([0-9]+)\z/) { $cur = $1; $procs++; $open = 1; next }
    if ($l =~ /\Af.+\z/s) { if ($open) { $files++ } else { $bad = 1 } next }
    unless ($l =~ /\An(.*)\z/s && $open) { $bad = 1; next }
    $names++;
    next if $cur == $$;
    my $name = $1;
    for my $x (@prefix) { if ($name eq $x || index($name, "$x/") == 0) { $hit = "process $cur holds " . rc_clip($name, 120) unless defined $hit } }
  }
  close $p;
  my $code = $? >> 8; my $sig = $? & 127;
  return ("unknown", "lsof ended abnormally") if $sig || $code > 1;
  return ("unknown", "lsof gave no answer") unless $lines;
  return ("unknown", "the lsof answer is not a listing of processes with files and names") if $bad || !$procs || !$files || !$names;
  return defined $hit ? ("hit", $hit) : ("clear", "no process of this user has an open file or working directory there");
}
# Evidence, not proof, that no writer is left: stamps of the runs, a quiet period of the whole tree, and no process holding it. Returns 1 or 0, a detail, and the newest ctime seen.
sub rc_writer {
  my ($c) = @_;
  for my $m (@{$c->{regular}}) {
    next if defined $m->{ended};
    return (0, "the run of marker $m->{nonce} never stamped an end and its marker is younger than 2 hours", undef) if $m->{age} < 7200;
  }
  my @rd = map { $_->{dir} } @{$c->{rfolders}};
  my @mk = map { $_->{path} } @{$c->{regular}};
  return (0, "something there changed while the files were being listed and read, so what was saved could miss it", undef) if $c->{scanMoved};
  my ($n1, $b1) = rc_newest_ctime($c->{mirror}, \@rd, \@mk);
  return (0, "part of the mirror could not be read, so quiet cannot be shown", undef) if $b1;
  return (0, "something there changed after the files were listed and read, so what was saved could miss it", undef) if $n1 != $c->{ctime0};
  my $age = int(time - $n1);
  return (0, "something there changed $age s ago; it must be quiet for $RC_QUIET s", undef) if $age < $RC_QUIET;
  my @pre = map { Cwd::abs_path($_) } grep { defined } ($c->{mirror}, @rd);
  my ($st, $why) = rc_lsof(grep { defined } @pre);
  return (0, $why, undef) unless $st eq "clear";
  sleep $RC_GAP if $RC_GAP;
  my ($n2, $b2) = rc_newest_ctime($c->{mirror}, \@rd, \@mk);
  return (0, "the mirror changed while it was checked", undef) if $b2 || $n2 != $n1;
  return (1, "quiet for $age s and no process holds it", $n1);
}
sub rc_free_bytes {
  my ($path) = @_;
  while (length $path && !-d $path) { $path =~ s{/[^/]*\z}{}; }
  return undef unless length $path;
  my $pid = open(my $p, "-|", "df", "-Pk", $path) or return undef;
  my @lines = <$p>;
  return undef unless close($p);
  for my $l (reverse @lines) { return $1 * 1024 if $l =~ /\A.*?\s+\d+\s+\d+\s+(\d+)\s+\d+%\s+\S/ }
  return undef;
}
# What a recovery of this key would do now, from the files only; or a refusal.
sub rc_compute {
  my ($w, $key) = @_;
  return { refuse => ["unsafe", "the work folder ~/.bb-slots/work is missing or goes through a link"] } unless defined $w->{work};
  my @all = rc_markers($w, $key);
  my @reg = grep { $_->{regular} } @all;
  my @ign = grep { !$_->{regular} } @all;
  return { refuse => ["no-marker", "this key has no unreturned marker on this machine"] } unless @reg;
  return { refuse => ["too-many-markers", scalar(@reg) . " markers of this key are more than the $RC_MARKERS_MAX one recovery handles; recover by hand (README, Recovering an unreturned mirror)"] } if @reg > $RC_MARKERS_MAX;
  return { refuse => ["marker-link", "a marker of this key is a link; remove it by hand if it is yours"] } if grep { $_->{link} } @reg;
  my $mirror = "$w->{work}/$key";
  my @ms = lstat($mirror);
  return { refuse => ["no-mirror", "the mirror of this key is missing"] } unless @ms && -d _ && !-l _;
  my $old = rc_load_snap("$w->{work}/$key.snap");
  return { refuse => ["no-baseline", "the baseline of the mirror (<key>.snap) is missing or unreadable, so the files only in the mirror cannot be told"] } unless $old;
  # The inventory and the hashing can take long, so they are bracketed: the newest change time of the whole set is read before them and again after, and a
  # write to any file in between (even one already read) shows as a different value. rc_writer then requires the first quiet-period sample to be that same value.
  my (%rseen, @rdirs);
  for my $m (@reg) { push @rdirs, $m->{rdir} if defined $m->{rdir} && !$rseen{$m->{rdir}}++ }
  my @mpaths = map { $_->{path} } @reg;
  my ($ctime0, $bad0) = rc_newest_ctime($mirror, \@rdirs, \@mpaths);
  my ($chg, $del) = rc_scan($mirror, $old);
  rc_hook("AFTER_SCAN");
  my (%seen, @rf);
  for my $m (@reg) {
    next unless defined $m->{rdir} && !$seen{$m->{rdir}}++;
    my ($b, $f, $bad) = rc_tree_size($m->{rdir});
    push @rf, { dir => $m->{rdir}, attempt => $m->{attempt}, bytes => $b, files => $f, bad => $bad };
  }
  my ($cb, $rb, $db) = (0, 0, 0);
  $cb += $_->{size} for @$chg;
  $rb += $_->{bytes} for @rf;
  $db += length(rc_q($_)) + 1 for @$del;
  my $listing = 0; $listing += length(rc_q($_->{path})) + 40 for @$chg;
  my $mb = 0; $mb += $_->{size} for @reg;
  my ($ctime1, $bad1) = rc_newest_ctime($mirror, \@rdirs, \@mpaths);
  return { mirror => $mirror, ctime0 => $ctime0, scanMoved => ($bad0 || $bad1 || $ctime1 != $ctime0) ? 1 : 0, markers => \@all, regular => \@reg, ignored => \@ign, changed => $chg, deleted => $del, rfolders => \@rf, changedBytes => $cb, resultBytes => $rb,
    planned => $cb + $rb + $db + $listing + $mb + 65536, old => $old };
}
sub rc_plan_view {
  my ($w, $key, $c, $checks) = @_;
  my @paths = map { { path => rc_clip($_->{path}, 80), type => $_->{type}, size => rc_num($_->{size}) } } @{$c->{changed}}[0 .. (@{$c->{changed}} > 200 ? 199 : $#{$c->{changed}})];
  my @dp = map { rc_clip($_, 80) } @{$c->{deleted}}[0 .. (@{$c->{deleted}} > 20 ? 19 : $#{$c->{deleted}})];
  my @mk = map { rc_marker_view($_) } @{$c->{regular}}[0 .. (@{$c->{regular}} > 20 ? 19 : $#{$c->{regular}})];
  my @ig = map { rc_clip($_->{nonce}, 32) } @{$c->{ignored}}[0 .. (@{$c->{ignored}} > 20 ? 19 : $#{$c->{ignored}})];
  my $free = rc_free_bytes($w->{rec});
  my $ready = !grep { !$_->{ok} } @$checks;
  return { result => "plan", key => $key, markers => \@mk, markerCount => rc_num(scalar @{$c->{regular}}), ignored => \@ig,
    changed => { count => rc_num(scalar @{$c->{changed}}), bytes => rc_num($c->{changedBytes}) }, deleted => { count => rc_num(scalar @{$c->{deleted}}) },
    paths => \@paths, pathsTruncated => rc_bool(@{$c->{changed}} > 200), deletedPaths => \@dp, deletedTruncated => rc_bool(@{$c->{deleted}} > 20),
    resultFolders => rc_num(scalar @{$c->{rfolders}}), resultBytes => rc_num($c->{resultBytes}), plannedBytes => rc_num($c->{planned}), freeBytes => defined $free ? rc_num($free) : undef,
    backupFolder => rc_clip("$w->{rec}/$key-<yyyymmdd-hhmmss>-<random>", 300),
    checks => [ map { { code => $_->{code}, ok => rc_bool($_->{ok}), detail => rc_clip($_->{detail}, 300) } } @$checks ], ready => rc_bool($ready) };
}
# Without a lock: is a runner holding the mirror? The kernel lock is tried and let go at once; a legacy lock directory counts as a runner unless it is the plain
# leftover of a dead runner of this version (a real directory with nothing but the marker), which apply takes over under the kernel lock.
sub rc_busy_probe {
  my ($base, $key) = @_;
  my $fp = "$base/$key.flock";
  my @l = lstat($fp);
  if (@l) {
    return (1, "the lock file is a link or not a regular file") unless -f _ && !-l _;
    sysopen(my $f, $fp, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or return (1, "the lock file cannot be opened");
    my @a = stat($f); my @b = lstat($fp);
    return (1, "the lock file was replaced") unless @a && @b && $a[0] == $b[0] && $a[1] == $b[1];
    return (1, "a runner holds the mirror lock") unless flock($f, LOCK_EX | LOCK_NB);
  }
  my $lk = "$base/$key.lock";
  my @d = lstat($lk);
  if (@d) {
    return (1, "the legacy lock is not a plain directory") unless -d _ && !-l _;
    my @e = list_dir($lk);
    return (1, "a runner holds the legacy lock") unless @e == 1 && $e[0] eq "flock-owner" && -f "$lk/flock-owner" && !-l "$lk/flock-owner";
  }
  return (0, "no runner holds the mirror");
}
sub rc_checks {
  my ($w, $key, $c, $busy) = @_;
  my @r;
  push @r, { code => "busy", ok => !$busy->[0], detail => $busy->[1] };
  push @r, { code => "no-baseline", ok => 1, detail => "the baseline of the mirror is readable" };
  my ($ok, $why, $ctime) = rc_writer($c);
  push @r, { code => "writer-possible", ok => $ok, detail => $why };
  my $free = rc_free_bytes($w->{rec});
  my $need = $c->{planned} + $RC_SPACE_MARGIN;
  push @r, { code => "no-space", ok => (defined $free && $free >= $need), detail => defined $free ? "$free bytes free, $need needed" : "the free space of the recovery volume cannot be read" };
  push @r, { code => "too-large", ok => ($c->{planned} <= $RC_MAX_BYTES), detail => "$c->{planned} bytes to save, at most $RC_MAX_BYTES" };
  return (\@r, $ctime);
}
sub rc_plan {
  my ($w, $key) = @_;
  my $c = rc_compute($w, $key);
  return rc_refuse(@{$c->{refuse}}) if $c->{refuse};
  my $busy = [rc_busy_probe($w->{work}, $key)];
  my ($checks) = rc_checks($w, $key, $c, $busy);
  return rc_plan_view($w, $key, $c, $checks);
}
sub rc_list {
  my ($w) = @_;
  my @m = rc_markers($w, undef);
  my $total = @m;
  my @shown = map { rc_marker_view($_) } @m[0 .. ($total > 200 ? 199 : $total - 1)];
  return { result => "list", total => rc_num($total), markers => \@shown };
}
sub rc_hook { my ($n) = @_; my $c = $ENV{"SLOTS_RUN_TEST_RECOVER_$n"}; system("sh", "-c", $c) if defined $c && length $c }
sub rc_sha {
  my ($p) = @_;
  sysopen(my $f, $p, O_RDONLY | O_NOFOLLOW) or die "cannot read $p: $!\n";
  binmode $f;
  my $d = Digest::SHA->new(256); my ($n, $buf) = (0, "");
  while (1) { my $r = sysread($f, $buf, 1 << 20); die "read $p: $!\n" unless defined $r; last unless $r; $d->add($buf); $n += $r }
  close $f;
  return ($d->hexdigest, $n);
}
# rc_copy <source> <destination>: a file is copied by its bytes (the mode kept), a link as a link; returns what to verify later.
sub rc_copy {
  my ($src, $dst) = @_;
  my @l = lstat($src) or die "cannot stat $src: $!\n";
  if (-l _) {
    my $t = readlink($src); die "cannot read the link $src\n" unless defined $t;
    symlink($t, $dst) or die "cannot create the link $dst: $!\n";
    my $c = readlink($dst); die "the link $dst differs\n" unless defined $c && $c eq $t;
    return { src => $src, dst => $dst, type => "l", hash => $t, size => 0 };
  }
  die "$src is not a regular file or a link\n" unless -f _;
  sysopen(my $in, $src, O_RDONLY | O_NOFOLLOW) or die "cannot read $src: $!\n";
  binmode $in;
  my @is = stat($in); die "$src changed while it was opened\n" unless @is && $is[0] == $l[0] && $is[1] == $l[1];
  sysopen(my $out, $dst, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or die "cannot create $dst: $!\n";
  binmode $out;
  my $d = Digest::SHA->new(256); my ($n, $buf) = (0, "");
  while (1) {
    my $r = sysread($in, $buf, 1 << 20); die "read $src: $!\n" unless defined $r; last unless $r;
    $d->add($buf); $n += $r;
    my $o = 0;
    while ($o < length $buf) { my $x = syswrite($out, $buf, length($buf) - $o, $o); die "write $dst: $!\n" unless defined $x; $o += $x }
  }
  close $in;
  close($out) or die "close $dst: $!\n";
  chmod($l[2] & 07777, $dst) or die "chmod $dst: $!\n";
  return { src => $src, dst => $dst, type => "f", hash => $d->hexdigest, size => $n };
}
sub rc_mkdirs {
  my ($root, $rel) = @_;
  my $cur = $root;
  for my $part (grep { length } split m{/}, $rel) { $cur .= "/$part"; unless (-d $cur) { mkdir $cur, 0700 or die "cannot create $cur: $!\n" } }
}
sub rc_copy_tree {
  my ($src, $dst, $out) = @_;
  my @l = lstat($src) or die "cannot stat $src: $!\n";
  if (-d _ && !-l _) {
    mkdir $dst, 0700 or die "cannot create $dst: $!\n";
    opendir(my $h, $src) or die "cannot read $src: $!\n";
    my @e = sort grep { $_ ne "." && $_ ne ".." } readdir $h; closedir $h;
    rc_copy_tree("$src/$_", "$dst/$_", $out) for @e;
    chmod(($l[2] & 07777) | 0700, $dst);
    return;
  }
  push @$out, rc_copy($src, $dst);
}
sub rc_write {
  my ($p, $text) = @_;
  sysopen(my $f, $p, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or die "cannot create $p: $!\n";
  binmode $f;
  my $o = 0;
  while ($o < length $text) { my $x = syswrite($f, $text, length($text) - $o, $o); die "write $p: $!\n" unless defined $x; $o += $x }
  close($f) or die "close $p: $!\n";
}
sub rc_lock {
  my ($base, $key) = @_;
  my $fp = "$base/$key.flock";
  sysopen(my $f, $fp, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK) or return (undef, "the lock file cannot be opened");
  my @a = stat($f); return (undef, "the lock file is not a regular file") unless @a && -f _;
  my @b = lstat($fp);
  return (undef, "the lock file was replaced") unless @b && -f _ && !-l _ && $a[0] == $b[0] && $a[1] == $b[1];
  return (undef, "a runner holds the mirror lock") unless flock($f, LOCK_EX | LOCK_NB);
  my $lk = "$base/$key.lock";
  unless (mkdir $lk) {
    return (undef, "a runner holds the legacy lock") unless take_lock($lk) == 0;
    return (undef, "a runner holds the legacy lock") unless mkdir $lk;
  }
  if (sysopen(my $o, "$lk/flock-owner", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW)) { close $o }
  return ($f, undef);
}
sub rc_apply_locked {
  my ($w, $key) = @_;
  my $c = rc_compute($w, $key);
  return rc_refuse(@{$c->{refuse}}) if $c->{refuse};
  return rc_refuse("too-large", "$c->{planned} bytes would be saved, over the limit of $RC_MAX_BYTES; recover by hand (README, Recovering an unreturned mirror)") if $c->{planned} > $RC_MAX_BYTES;
  my $free = rc_free_bytes($w->{rec});
  return rc_refuse("no-space", "the free space of the recovery volume cannot be read") unless defined $free;
  my $need = $c->{planned} + $RC_SPACE_MARGIN;
  return rc_refuse("no-space", "$free bytes are free where the backup goes, $need are needed") if $free < $need;
  my ($ok, $why, $ctime) = rc_writer($c);
  return rc_refuse("writer-possible", $why) unless $ok;
  rc_hook("AFTER_PLAN");
  my $rec = $w->{rec};
  unless (lstat($rec)) { mkdir $rec, 0700 or return rc_refuse("backup-failed", "cannot create the recovery folder: $!") }
  my $rr = managed_root($rec, 0);
  return rc_refuse("backup-failed", "the recovery folder is a link or not a folder") unless defined $rr;
  my @rs = lstat($rr);
  return rc_refuse("backup-failed", "the recovery folder is not owned by this user") unless @rs && $rs[4] == $<;
  chmod 0700, $rr;
  my $bk;
  for (1 .. 8) {
    my @t = gmtime;
    my $stamp = sprintf("%04d%02d%02d-%02d%02d%02d", $t[5] + 1900, $t[4] + 1, $t[3], $t[2], $t[1], $t[0]);
    my $rnd = join "", map { ("a" .. "z", "0" .. "9")[int rand 36] } 1 .. 6;
    if (mkdir "$rr/$key-$stamp-$rnd", 0700) { $bk = "$rr/$key-$stamp-$rnd"; last }
  }
  return rc_refuse("backup-failed", "cannot create a backup folder in $rr") unless defined $bk;
  $RC_BACKUP = $bk;
  rc_write("$bk/PARTIAL", "this backup is not complete or not verified yet; do not rely on it\n");
  my @done;
  for my $d (qw(mirror returns markers)) { mkdir "$bk/$d", 0700 or die "cannot create $bk/$d: $!\n" }
  for my $f (@{$c->{changed}}) {
    my $rel = $f->{path};
    (my $dir = $rel) =~ s{/?[^/]*\z}{};
    rc_mkdirs("$bk/mirror", $dir);
    my $r = rc_copy("$c->{mirror}/$rel", "$bk/mirror/$rel");
    die { code => "writer-possible", detail => "a file of the mirror changed after it was planned: " . rc_clip($rel, 120) } unless $r->{hash} eq $f->{hash};
    $r->{plan} = $f->{hash};
    push @done, $r;
  }
  for my $rf (@{$c->{rfolders}}) { rc_copy_tree($rf->{dir}, "$bk/returns/$rf->{attempt}", \@done) }
  for my $m (@{$c->{regular}}) { push @done, rc_copy($m->{path}, "$bk/markers/$m->{name}") }
  my @files = grep { $_->{type} eq "f" } @done;
  my $lines = join("", map { "$_->{size}\t$_->{type}\t" . rc_q($_->{path}) . "\n" } @{$c->{changed}});
  rc_write("$bk/FILES.txt", $lines);
  rc_write("$bk/DELETED.txt", join("", map { rc_q($_) . "\n" } @{$c->{deleted}}));
  my $host = `hostname 2>/dev/null`; $host = "unknown" unless defined $host && length $host; chomp $host;
  my @t = gmtime;
  rc_write("$bk/RECOVERY.txt", "key: $key\nhost: " . rc_str($host) . "\ntime: " . sprintf("%04d-%02d-%02dT%02d:%02d:%02dZ", $t[5] + 1900, $t[4] + 1, $t[3], $t[2], $t[1], $t[0]) . "\n"
    . "markers: " . join(" ", map { $_->{name} } @{$c->{regular}}) . "\nfiles only in the mirror: " . scalar(@{$c->{changed}}) . " (" . $c->{changedBytes} . " bytes), see FILES.txt; copied under mirror/\n"
    . "deleted since the baseline: " . scalar(@{$c->{deleted}}) . ", see DELETED.txt (they cannot be copied)\nresult folders: " . scalar(@{$c->{rfolders}}) . " (" . $c->{resultBytes} . " bytes), copied under returns/\n"
    . "paths in the lists are written with a backslash doubled and every byte outside printable ASCII as \\xNN\n");
  rc_hook("AFTER_COPY");
  # Verification: every copy is read back and compared, and every source is read once more; a source that changed is a writer, not a copy error.
  for my $r (@done) {
    if ($r->{type} eq "l") {
      my $a = readlink($r->{src}); my $b = readlink($r->{dst});
      die { code => "writer-possible", detail => "a link changed while it was copied" } unless defined $a && $a eq $r->{hash};
      die "the copy of a link differs: $r->{dst}\n" unless defined $b && $b eq $r->{hash};
      next;
    }
    my ($h2, $n2) = rc_sha($r->{dst});
    die "the copy differs from its source: $r->{dst}\n" unless $h2 eq $r->{hash} && $n2 == $r->{size};
    my ($h3, $n3) = rc_sha($r->{src});
    die { code => "writer-possible", detail => "a source changed while it was copied: " . rc_clip($r->{src}, 120) } unless $h3 eq $r->{hash} && $n3 == $r->{size};
  }
  my @rd = map { $_->{dir} } @{$c->{rfolders}};
  my ($n3, $b3) = rc_newest_ctime($c->{mirror}, \@rd, [map { $_->{path} } @{$c->{regular}}]);
  die { code => "writer-possible", detail => "the mirror or a result folder changed while it was copied" } if $b3 || $n3 != $ctime;
  unlink "$bk/PARTIAL" or die "cannot remove $bk/PARTIAL: $!\n";
  rc_hook("BEFORE_UNLINK");
  # The backup is verified. A removal that the host could kill half way would leave some markers gone, each with a verified backup, but the run would not
  # say so: it starts only with time to finish.
  my $left = $RC_BOUND - (time - $^T);
  return rc_refuse("timeout-risk", "the backup in $bk is complete and verified, but only $left s of the $RC_BOUND s limit are left to remove the markers; nothing was removed; run the command again") if $left < $RC_REMOVE_MARGIN;
  my (@removed, @kept);
  for my $m (@{$c->{regular}}) {
    my @n = lstat($m->{path});
    if (@n && -f _ && !-l _ && $n[0] == $m->{dev} && $n[1] == $m->{ino} && $n[7] == $m->{size} && $n[9] == $m->{mtime} && unlink($m->{path})) { push @removed, rc_clip($m->{nonce}, 32) } else { push @kept, rc_clip($m->{nonce}, 32) }
  }
  return { result => "applied", key => $key, backup => rc_clip($bk, 300), changed => { count => rc_num(scalar @{$c->{changed}}), bytes => rc_num($c->{changedBytes}) },
    deleted => { count => rc_num(scalar @{$c->{deleted}}) }, copied => { files => rc_num(scalar @files), bytes => rc_num($c->{changedBytes} + $c->{resultBytes}) },
    markersRemoved => [@removed[0 .. ($#removed > 49 ? 49 : $#removed)]], markersKept => [@kept[0 .. ($#kept > 49 ? 49 : $#kept)]],
    residual => "A descendant of the interrupted run that left the mirror as its working directory and keeps no file open between writes is caught only by the quiet period." };
}
sub rc_apply {
  my ($w, $key) = @_;
  return rc_refuse("unsafe", "the work folder ~/.bb-slots/work is missing or goes through a link") unless defined $w->{work};
  my @pre = grep { $_->{regular} } rc_markers($w, $key);
  return rc_refuse("no-marker", "this key has no unreturned marker on this machine") unless @pre;
  my ($lock, $why) = rc_lock($w->{work}, $key);
  return rc_refuse("busy", $why) unless $lock;
  my $res = eval { rc_apply_locked($w, $key) };
  if (!$res) {
    my $e = $@;
    $res = (ref $e eq "HASH" && defined $e->{code}) ? rc_refuse($e->{code}, $e->{detail}) : rc_refuse("backup-failed", ref $e ? "failed" : "$e");
  }
  unlink "$w->{work}/$key.lock/flock-owner"; rmdir "$w->{work}/$key.lock";
  return $res;
}
if ($mode eq "recover") {
  my ($sub, $key) = ($m, $a2);
  die "usage: recover list | plan <key> | apply <key>\n" unless defined $sub && $sub =~ /\A(?:list|plan|apply)\z/;
  die "usage: recover plan|apply <key>\n" if $sub ne "list" && !(defined $key && $key =~ /\A[0-9a-f]{16}(?:-git)?\z/);
  die "usage: recover list\n" if $sub eq "list" && defined $key;
  my $w = rc_paths();
  my $out = $sub eq "list" ? rc_list($w) : $sub eq "plan" ? (defined $w->{work} ? rc_plan($w, $key) : rc_refuse("unsafe", "the work folder ~/.bb-slots/work is missing or goes through a link")) : rc_apply($w, $key);
  print rc_js($out), "\n";
  exit 0;
}
if ($mode eq "goshim") {
  # goshim <per-run temp folder> <card key>: writes <folder>/.slots-go/go and its exec helper. With that folder first in PATH, the binary of a
  # "go test -count=1" runs as "<card>_<package>.test". Any failure exits 1 and the command runs as without it.
  my ($tmp, $card) = @ARGV;
  exit 1 unless defined $card && $card =~ /\A[A-Z0-9-]+\z/ && defined $tmp && $tmp =~ m{\A/} && $tmp !~ /[\s:"\x27]/;
  exit 1 unless grep { length && !m{/\.slots-go/*\z} && -f "$_/go" && -x _ } split /:/, ($ENV{PATH} // ""), -1;
  my $dir = "$tmp/.slots-go";
  mkdir $dir, 0700 or exit 1;
  my $put = sub {
    my ($name, $body) = @_;
    open(my $f, ">", "$dir/$name") or exit 1;
    print {$f} "#!$^X\n", $body or exit 1;
    close $f or exit 1;
    chmod 0700, "$dir/$name" or exit 1;
  };
  $put->("slots-go-exec", "my \$card = \"$card\";\n" . <<\END);
# go test -exec helper: <this> <test binary> <arguments>. Same process id. argv[0] is the path of the named link, because
# Activity Monitor can take the name from it; the .test suffix and no space keep tests that read or restart os.Args[0] working.
$SIG{FPE} = "DEFAULT"; # perl ignores it
my $bin = shift @ARGV;
if ($bin =~ m{\A(.*)/([^/]+)\.test\z}s) {
  my $link = "$1/${card}_$2.test";
  if (link $bin, $link) { exec { $link } $link, @ARGV }
}
exec { $bin } $bin, @ARGV;
print STDERR "slots-go-exec: cannot run $bin: $!\n";
exit 127;
END
  $put->("go", "my \$helper = \"" . quotemeta("$dir/slots-go-exec") . "\";\n" . <<\END);
# The go of this run: adds -exec to "go test -count=1" and always ends as the real go. It prints nothing of its own.
$SIG{FPE} = "DEFAULT"; # perl ignores it
# The real go, its tests and everything they start see the PATH of the caller, so the result cache is kept from one run to the next.
my @path = grep { !m{/\.slots-go/*\z} } split /:/, ($ENV{PATH} // ""), -1;
$ENV{PATH} = join ":", @path;
my ($go) = grep { -f && -x _ } map { (length ? $_ : ".") . "/go" } @path;
unless (defined $go) { print STDERR "go: not found in PATH\n"; exit 127 }
# bash names the script it started in _, a new path in every run: a test that reads it would never be cached.
$ENV{_} = $go if ($ENV{_} // "") =~ m{/\.slots-go/go\z};
my $i = @ARGV && $ARGV[0] =~ /\A--?C\z/ ? 2 : @ARGV && $ARGV[0] =~ /\A--?C=/ ? 1 : 0;
if (($ARGV[$i] // "") eq "test" && !grep(/\A--?exec(?:=|\z)/, @ARGV)) {
  # Only a command line where every count flag is surely a flag, and says 1: -count=1 is the value of -run in "-run -count=1".
  my %bool = map { $_ => 1 } qw(-v -race -short -failfast -json -cover -benchmem -trimpath -x -a -work -fullpath);
  my ($one, $doubt) = (0, 0);
  for (my $j = $i + 1; $j < @ARGV; $j++) {
    my $arg = $ARGV[$j];
    last if $arg eq "-args" || $arg eq "--args" || $arg eq "--";
    next unless $arg =~ /\A--?(?:test\.)?count(?:=(.*))?\z/s;
    my ($before, $value) = ($ARGV[$j - 1], $1);
    $value = $ARGV[++$j] // "" unless defined $value;
    if ($value eq "1" && ($before !~ /\A-/ || $before =~ /=/ || $bool{$before})) { $one = 1 } else { $doubt = 1 }
  }
  if ($one && !$doubt) {
    # The probe runs with the -C of the command: the module there can select another toolchain than the one of this directory.
    my $next = $ARGV[$i + 1] // "";
    my $after = $next =~ /\A--?C\z/ ? 2 : $next =~ /\A--?C=/ ? 1 : 0;
    my @chdir = (@ARGV[0 .. $i - 1], @ARGV[$i + 1 .. $i + $after]);
    # Includes what "go env -w" saved. A -exec of the caller and a cross build keep their own way to run the binary.
    my @env;
    my $pid = open(my $h, "-|");
    if (defined $pid) {
      if (!$pid) { open STDERR, ">", "/dev/null"; exec { $go } "go", @chdir, "env", qw(GOFLAGS GOOS GOARCH GOHOSTOS GOHOSTARCH); exit 1 }
      chomp(@env = <$h>);
      @env = () unless close $h;
    }
    if (@env == 5 && $env[0] !~ /(?:\A|[\s"\x27])--?exec(?:=|[\s"\x27]|\z)/ && $env[1] eq $env[3] && $env[2] eq $env[4]) {
      # -C stays the first flag of the subcommand.
      splice @ARGV, $i + 1 + $after, 0, "-exec", $helper;
    }
  }
}
exec { $go } "go", @ARGV;
print STDERR "go: cannot run $go: $!\n";
exit 126;
END
  exit 0;
}
die "unknown mode $mode\n";
'
# Runs on the other machine: lock the mirror for the whole run, refresh it, install dependencies when a lockfile changed,
# run the command as a child, then pack what it wrote. The mirror holds only uploaded files when the command starts,
# so every other file afterwards, and every uploaded file whose content changed, came from the command.
RUNNER='
key=$1 rel=$2 hash=$3 upload=$4 nonce=$5 retmax=$6 pl=$7 gitmode=$8 upload_parts=$9 reg=${10}; shift 10
# A carried input copy: the use it belongs to, its lease, the placeholder the arguments use for its folder, and its uploaded archive. All empty without --input.
iuse=$1 ilease=$2 itoken=$3 ifile=$4; shift 4
# The id of this attempt, 1 to skip the sweeps of leftovers from other sessions, the upload age limit in minutes, the absolute time
# (seconds since the epoch) after which this attempt may not start any more, and the minimum free disk in bytes for the early removal of
# old mirrors (empty: none), and the card key of the caller (empty: none). All six come before the arguments of the command itself, so they are
# read before the shift.
attempt=$1 nosweep=$2 upmin=$3 updead=$4 diskmin=$5 card=$6; shift 6
base=$HOME/.bb-slots/work m=$HOME/.bb-slots/work/$key updir=${upload%/*}
# The result files of this attempt live in their own folder, kept 8 days; the wrapper removes it once everything is applied.
retdir=$HOME/.bb-slots/returns/$attempt ret=$HOME/.bb-slots/returns/$attempt/ret
mark=$m.unreturned.$nonce
perl=/usr/bin/perl; [ -x "$perl" ] || perl=$(command -v perl)
# legacy: this run holds the directory lock and removes it on exit. prep: this run began changing the mirror (its Git metadata and the sidecars
# of the unpack), and only then are those its own to remove: a run that ended before that, for example on an expired budget, leaves a mirror
# it never prepared exactly as it found it.
legacy= prep=
# upload_ok: the upload path was validated, so this run may remove what it names. ifile_ok: the same for the input upload. made_ret: this run created
# its result folder. Nothing is removed by a path that was not validated, and nothing is removed that this run did not make or was not handed.
upload_ok= ifile_ok= made_ret=
# The phase now running; the setup-failed marker names it. Empty means unknown.
setup_step=mirror-init
cleanup_mirror() {
  [ -n "$legacy" ] || return
  if [ -n "$prep" ] && [ -n "$gitmode" ]; then rm -rf "$m/.git"; fi
  rm -f "$m.lock/flock-owner"; rmdir "$m.lock" 2>/dev/null
}
trap cleanup_mirror EXIT
remove_upload() {
  [ -n "$upload_ok" ] || return 0
  rm -f "$upload" "$upload".part.*
}
# The whole transfer folder of this attempt (managed name only).
drop_updir() {
  [ -n "$upload_ok" ] || return 0
  case $updir in */bb-slots-u-"$attempt") rm -rf "$updir" ;; esac
}
fail() {
  remove_upload
  [ -z "$ifile" ] || [ -z "$ifile_ok" ] || rm -f "$ifile"
  drop_updir
  [ -z "$made_ret" ] || rmdir "$retdir" 2>/dev/null
  if [ -n "$prep" ]; then rm -f "$m.tgz" "$m.new.raw"; fi
  echo "slots-run: $1" >&2; echo "slots-run setup-failed $nonce${setup_step:+ $setup_step}"; exit 69
}
decode_upload() {
  part=1
  while [ "$part" -le "$upload_parts" ]; do
    base64 -d <"$upload.part.$part" || return 1
    part=$((part + 1))
  done
}
case $attempt in term_[a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9]) ;; *) fail "invalid attempt id" ;; esac
# The mirror key is 16 hexadecimal digits, with -git after them for a Git snapshot.
kd=${key%-git}
case ${kd:-x} in *[!0-9a-f]*) fail "invalid mirror key" ;; esac
[ "${#kd}" -eq 16 ] || fail "invalid mirror key"
case ${updead:-x} in *[!0-9]*) fail "invalid transfer deadline" ;; esac
# The folder of a relative path never leaves the mirror.
case /$rel/ in */../*) fail "invalid relative path" ;; esac
# Nothing is removed by an upload path until it has passed every check: absolute, without . or .. components, named for this attempt and the
# file the wrapper writes, and with no link anywhere in the path below the platform temp directory or the home folder.
case $upload in /*) ;; *) fail "invalid upload path" ;; esac
case /$upload/ in */../*|*/./*) fail "invalid upload path" ;; esac
case $updir in */bb-slots-u-"$attempt") ;; *) fail "invalid upload path" ;; esac
[ "$upload" = "$updir/upload.b64" ] || fail "invalid upload path"
"$perl" -e "$pl" nolink "$updir" 1 || fail "the transfer folder $updir is or goes through a link"
upload_ok=1
case $ifile in "") ;; "$updir"/*) case /$ifile/ in */../*|*/./*) fail "invalid input upload path" ;; esac; ifile_ok=1 ;; *) fail "invalid input upload path" ;; esac
# The clock of this machine, in seconds. SLOTS_RUN_TEST_CLOCK names a file holding the time, as in the wrapper.
rnow() { if [ -n "${SLOTS_RUN_TEST_CLOCK:-}" ]; then cat "$SLOTS_RUN_TEST_CLOCK"; else date +%s; fi; }
# The transfer budget is absolute, apart from the wait for the mirror locks: nothing on this machine changes after it, however long the
# wrapper was stopped.
expired() { [ "$(rnow)" -ge "$updead" ]; }
# The upload must be complete (the control file is written last) and no part older than the wrapper allows.
setup_step=upload
[ -f "$updir/ready" ] || fail "the upload to this machine is not complete"
# The control file holds the use id of the wrapper (an older one wrote another word); the unreturned marker names it.
wu=$(cat "$updir/ready" 2>/dev/null)
case $wu in use-*[!0-9]*) wu= ;; use-[0-9]*) ;; *) wu= ;; esac
if [ "$upload_parts" -gt 0 ]; then
  part=1
  while [ "$part" -le "$upload_parts" ]; do [ -f "$upload.part.$part" ] || fail "an upload part is missing on this machine"; part=$((part + 1)); done
else
  [ -f "$upload" ] || fail "the upload is missing on this machine"
fi
[ -z "$(find "$updir" -type f -mmin +"$upmin" 2>/dev/null)" ] || fail "the upload on this machine is older than $upmin minutes"
! expired || fail "the transfer budget of this attempt ended before it started here"
setup_step=mirror-init
# Nothing below ~/.bb-slots is reached through a link, and nothing is created before every path this run will use has been checked: the folder of
# results of this attempt and the work folder, each with every component of its path.
"$perl" -e "$pl" nolink "$retdir" || fail "the results folder $HOME/.bb-slots/returns is or goes through a link"
"$perl" -e "$pl" nolink "$base" || fail "the work folder $base is or goes through a link"
# Only a folder this run made is removed again when it fails.
if [ ! -e "$retdir" ]; then (umask 077; mkdir -p "$retdir") || fail "cannot create $retdir"; made_ret=1; fi
[ -d "$retdir" ] || fail "cannot use $retdir"
mkdir -p "$base" || fail "cannot create $base"
# A kernel lock on fd 9 serializes runs on this mirror. It is dropped when this shell exits, whatever the cause.
# A failed redirection of `exec` would end this shell without a marker, so probe the file in a subshell first.
# Neither lock path is ever followed through a link: a link there refuses the run, and the file that was opened must be the one at the path.
[ ! -L "$m.flock" ] || fail "the mirror lock file $m.flock is a link"
[ ! -e "$m.flock" ] || [ -f "$m.flock" ] || fail "the mirror lock file $m.flock is not a regular file"
( : >>"$m.flock" ) 2>/dev/null || fail "could not open the mirror lock file $m.flock"
exec 9>>"$m.flock"
# Another run from this worktree holds the mirror for its whole run. The wrapper is told on stderr that this one waits, and since when.
lock_from= waited=
mirror_wait() { [ -n "$waited" ] || { waited=1; lock_from=$(rnow); echo "slots-run mirror-wait $nonce $lock_from" >&2; }; }
# First without blocking (status 2: another run holds it), so that the wait can be told.
"$perl" -e "use Fcntl q(:flock); open(F, q(>&=9)) or exit 1; exit(flock(F, LOCK_EX|LOCK_NB) ? 0 : 2)" 2>/dev/null
[ $? -ne 2 ] || mirror_wait
"$perl" -e "$pl" lock 9 "$m.flock" plain || fail "could not lock the mirror $m (is perl installed?)"
# Runners of older versions know only this directory lock. Hold it too, so they never refresh the mirror under this run.
n=0
while ! mkdir "$m.lock" 2>/dev/null; do
  # A real directory with this marker belongs to a runner of this version that died; we hold the flock, so no such runner is alive.
  "$perl" -e "$pl" takeover "$m.lock"
  case $? in
    0) continue ;;
    3) fail "the mirror lock $m.lock is not a plain lock directory; remove it if no run is active" ;;
  esac
  n=$((n + 1))
  [ "$n" -lt 600 ] || fail "mirror $m is locked; remove $m.lock if no run is active"
  mirror_wait
  sleep 1
done
: >"$m.lock/flock-owner"; legacy=1
echo "slots-run mirror-locked $nonce" >&2
# Waiting for another run is not part of the transfer: the deadline moves by the time of a wait, and only of a wait.
[ -z "$waited" ] || updead=$((updead + $(rnow) - lock_from))
# The mirror is created only under both locks, so a cleaner never finds a half-made one it may remove. A budget that was over before the
# wait began ends the attempt before the first change here.
! expired || fail "the transfer budget of this attempt ended while waiting for the mirror"
# A run from this worktree whose files may not have come back. When its result folder holds them (a packed result) this run only says where
# they are; when they exist only in the mirror (a result over the limit, a failed pack, a run that never wrote its summary) the mirror is
# not refreshed until the owner has recovered them and removed the marker, so this run is refused here, before anything is changed, and
# the wrapper runs the command locally.
for u in "$m".unreturned.*; do
  [ -f "$u" ] || continue
  if [ -n "$(find "$u" -maxdepth 0 -mtime +7 2>/dev/null)" ]; then rm -f "$u"; continue; fi
  ua=$("$perl" -e "$pl" marker "$u" 2>/dev/null) || ua=
  uu=$(LC_ALL=C sed -n "s/^use=\(use-[0-9][0-9]*\)$/\1/p" "$u" 2>/dev/null | head -n 1)
  if [ -n "$uu" ]; then uname="use=$uu"; else uname="use unknown"; fi
  uname="$uname, run ${ua:-unknown}"
  ustate=missing
  case $ua in
    term_[a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9])
      ur=$HOME/.bb-slots/returns/$ua/ret
      ustate=$(sed -n "s/^status=//p" "$ur.meta" 2>/dev/null); up=$(sed -n "s/^parts=//p" "$ur.meta" 2>/dev/null); ud=$(sed -n "s/^del=//p" "$ur.meta" 2>/dev/null)
      case $ustate in
        none) ;;
        packed)
          case ${up:-x} in *[!0-9]*) ustate=unreadable ;; *)
            i=1; while [ "$i" -le "$up" ]; do [ -f "$ur.$i" ] || ustate=incomplete; i=$((i + 1)); done
            [ "$ud" != 1 ] || [ -f "$ur.del" ] || ustate=incomplete ;; esac ;;
        *) ustate=${ustate:-missing} ;;
      esac ;;
  esac
  case $ustate in
    none|packed) ;;
    *)
      case $ustate in
        missing) cause="no result summary"
          case $ua in
            term_[a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9])
              [ -z "$(sed -n "/^status=/p" "$ur.meta" 2>/dev/null)" ] || cause="unknown result state" ;;
          esac ;; unreadable) cause="unreadable result summary" ;;
        incomplete) cause="result parts missing" ;; skipped) cause="result over the limit" ;;
        failed) cause="result could not be prepared" ;; *) cause="unknown result state" ;;
      esac
      # Check the status bytes separately for display: shell substitution can discard NULs.
      case $ua in
        term_[a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9][a-z0-9])
          expected=$ustate; case $ustate in unreadable|incomplete) expected=packed ;; missing) expected=__no_status_expected__ ;; esac
          if [ -f "$ur.meta" ] && ! "$perl" -e "use strict; use warnings; my (\$file,\$expected)=@ARGV; open my \$f, \"<\", \$file or exit 1; binmode \$f; my @s = grep { /^status=/ } <\$f>; exit(@s == 0 && \$expected eq \"__no_status_expected__\" ? 0 : @s == 1 && \$s[0] eq \"status=\$expected\\n\" ? 0 : 1);" "$ur.meta" "$expected" 2>/dev/null; then cause="unknown result state"; fi ;;
      esac
      result="no result folder recorded"
      [ -z "$ua" ] || result="~/.bb-slots/returns/$ua"
      fail "an earlier run from this worktree on this machine left files that exist only in the mirror ~/.bb-slots/work/${m##*/}; result: $result; cause: $cause; $uname" ;;
  esac
  echo "slots-run: an earlier run from this worktree on this machine ($uname) did not confirm that its files came back; they may be in $HOME/.bb-slots/returns/$ua or in the mirror $m, which this run refreshes; remove $u after recovering them" >&2
done
mkdir -p "$m" || fail "cannot create $m"
trap "fail \"stopped while preparing the mirror\"" HUP INT TERM
# An unchanged worktree is not unpacked again.
if [ -n "$gitmode" ] || [ "$(cat "$m.hash" 2>/dev/null)" != "$hash" ] || [ ! -f "$m.manifest" ]; then
  setup_step=mirror-unpack
  prep=1
  rm -f "$m.hash"
  if [ -n "$gitmode" ]; then
    rm -rf "$m/.git" || fail "could not reset Git metadata"
    decode_upload >"$m.tgz" && tar tzf "$m.tgz" >"$m.new.raw" &&
      sed -e "/^\.git$/d" -e "\|^\.git/|d" "$m.new.raw" | sort >"$m.new" || fail "could not read the Git snapshot"
    remove_upload
    rm -f "$m.new.raw"
    tar xzf "$m.tgz" -C "$m" || fail "could not unpack the Git snapshot"
  else
    { if [ "$upload_parts" -gt 0 ]; then decode_upload; else base64 -d <"$upload"; fi; } >"$m.tgz" && tar tzf "$m.tgz" | sort >"$m.new" && tar xzf "$m.tgz" -C "$m" || fail "could not unpack the worktree"
  fi
  if [ -f "$m.manifest" ]; then comm -23 "$m.manifest" "$m.new" | while IFS= read -r f; do rm -f "$m/$f"; done; fi
  mv "$m.new" "$m.manifest"; rm -f "$m.tgz"
  setup_step=dependencies
  d=$rel
  while :; do
    for f in package-lock.json bun.lock bun.lockb; do
      [ -f "$m/$d/$f" ] || continue
      sum=$(shasum "$m/$d/$f" | cut -c1-40)
      if [ "$(cat "$m/$d/node_modules/.bb-slots-lock" 2>/dev/null)" != "$sum" ]; then
        echo "slots-run: installing dependencies in $d" >&2
        case $f in
          package-lock.json) (cd "$m/$d" && npm ci --no-audit --no-fund </dev/null 9>&- >&2) ;;
          *) (cd "$m/$d" && bun install --frozen-lockfile </dev/null 9>&- >&2) ;;
        esac || fail "dependency install failed in $d"
        printf %s "$sum" >"$m/$d/node_modules/.bb-slots-lock"
      fi
      break
    done
    [ "$d" = . ] && break
    d=$(dirname "$d")
  done
  printf %s "$hash" >"$m.hash"
fi
trap - HUP INT TERM
setup_step=mirror-index
if [ -z "$gitmode" ]; then remove_upload; fi
touch "$m"
# Sweeps of leftovers from other sessions; --no-sweep skips them (the parts and results of this attempt are removed regardless).
others=1; [ -z "$nosweep" ] || others=
case ${diskmin:-x} in ""|*[!0-9]*) diskmin= ;; esac
"$perl" -e "$pl" reap "$base" "$key" "$others" "$diskmin" >/dev/null 2>&1
[ -n "$nosweep" ] || "$perl" -e "$pl" sweep "${updir%/*}" "$HOME/.bb-slots/returns" "$attempt" >/dev/null 2>&1
# Preserve dependency paths at the run directory and its parents.
active_deps=
d=$rel
while :; do
  for f in package-lock.json bun.lock bun.lockb; do
    if [ -f "$m/$d/$f" ]; then dep=$d/node_modules; dep=${dep#./}; active_deps="$active_deps
$dep"; break; fi
  done
  [ "$d" = . ] && break
  d=$(dirname "$d")
done
"$perl" -e "$pl" clean "$m" "$m.manifest" "$active_deps" && "$perl" -e "$pl" snap "$m" "$m.snap" || fail "could not index the mirror"
setup_step=git-verify
if [ -n "$gitmode" ]; then
  actual=$(git -C "$m" rev-list --parents -n 1 HEAD) &&
    [ "$actual" = "$(cat "$m/.git/slots-head")" ] || fail "Git HEAD or parents differ from the local snapshot"
  expected_main=$(cat "$m/.git/slots-main")
  actual_main=$(git -C "$m" rev-parse --verify --quiet refs/remotes/origin/main) || actual_main=
  [ "$actual_main" = "$expected_main" ] || fail "Git origin/main differs from the local snapshot"
  if [ -s "$m/.git/slots-shallow" ]; then
    cmp -s "$m/.git/shallow" "$m/.git/slots-shallow" || fail "Git shallow boundary differs from the local snapshot"
  else
    [ ! -e "$m/.git/shallow" ] || fail "Git snapshot is unexpectedly shallow"
  fi
  if [ -s "$m/.git/slots-excluded" ]; then
    # Only the objects of the files the source could not read may be missing.
    git -C "$m" rev-list --objects --missing=print HEAD ${expected_main:+"$expected_main"} >"$m/.git/slots-objects" || fail "Git snapshot history is incomplete"
    ! sed -n "s/^?//p" "$m/.git/slots-objects" | grep -qvxFf "$m/.git/slots-excluded" || fail "Git snapshot history is incomplete"
  elif [ -n "$expected_main" ]; then
    git -C "$m" rev-list --quiet --objects --missing=error HEAD "$expected_main" || fail "Git snapshot history is incomplete"
  else
    git -C "$m" rev-list --quiet --objects --missing=error HEAD || fail "Git snapshot history is incomplete"
  fi
  git -C "$m" --no-optional-locks status --porcelain -z >"$m/.git/slots-actual" || fail "Git status differs from the local snapshot"
  if ! cmp -s "$m/.git/slots-actual" "$m/.git/slots-status"; then
    "$perl" -e "$pl" statusdiff "$m/.git/slots-status" "$m/.git/slots-actual"
    fail "Git status differs from the local snapshot"
  fi
  rm -f "$m/.git/slots-head" "$m/.git/slots-main" "$m/.git/slots-shallow" "$m/.git/slots-actual" "$m/.git/slots-status" "$m/.git/slots-excluded" "$m/.git/slots-objects"
fi
# The input copy lives outside the mirror, under its own use. Its flock (fd 8) is held by this shell and by the command, which inherits it,
# so a cleaner that cannot take the lock never deletes a copy something may still read. The server removes the copy after the use ends.
if [ -n "$iuse" ]; then
  setup_step=input-stage
  case $iuse in use-[0-9]*) case ${iuse#use-} in *[!0-9]*) fail "invalid input use id" ;; esac ;; *) fail "invalid input use id" ;; esac
  istage_root=$HOME/.bb-slots/input-staging istage=$istage_root/$iuse
  (umask 077; mkdir -p "$istage_root") || fail "cannot create $istage_root"
  ( : >>"$istage.lock" ) 2>/dev/null || fail "could not open the input lock for $iuse"
  exec 8>>"$istage.lock"
  "$perl" -e "$pl" lock 8 "$istage.lock"
  case $? in 0) ;; 3) fail "the input copy for $iuse was already removed" ;; *) fail "could not lock the input copy for $iuse" ;; esac
  # Fences of removed copies are small; old ones with no copy beside them go.
  for f in "$istage_root"/use-*.lock; do
    [ -f "$f" ] && [ ! -d "${f%.lock}" ] && [ -n "$(find "$f" -mtime +7 2>/dev/null)" ] && rm -f "$f"
  done
  (umask 077; mkdir "$istage") || fail "input copy folder for $iuse exists or cannot be created"
  printf "use=%s\nlease=%s\n" "$iuse" "$ilease" >"$istage/owner.tmp" && mv "$istage/owner.tmp" "$istage/owner" || fail "could not record the owner of the input copy"
  base64 -d <"$ifile" >"$istage/in.tgz" && rm -f "$ifile" &&
    tar tzf "$istage/in.tgz" | "$perl" -e "$pl" ilist &&
    tar xzf "$istage/in.tgz" -C "$istage" && rm -f "$istage/in.tgz" || fail "could not unpack the input copy"
  "$perl" -e "$pl" isnap "$istage/in" "$istage/manifest.tmp" && mv "$istage/manifest.tmp" "$istage/manifest" || fail "could not record the input copy"
  n=$#
  while [ "$n" -gt 0 ]; do
    a=$1; shift
    case $a in *"$itoken"*) a=${a%%"$itoken"*}$istage${a#*"$itoken"} ;; esac
    set -- "$@" "$a"; n=$((n - 1))
  done
fi
# Nothing in the transfer folder is needed any more (the input archive was removed after it was unpacked).
drop_updir
setup_step=remote-cwd
mkdir -p "$m/$rel" && cd "$m/$rel" || { echo "slots-run setup-failed $nonce $setup_step"; exit 69; }
setup_step=
# From here the files the command writes exist only here until the wrapper confirms they were applied: the marker protects the mirror from
# the cleaner for 8 days from its last stamp (the end of this run), the wrapper removes it when the return is complete.
# The marker is the protection of those files: no marker, no command.
setup_step=mirror-init
! expired || fail "the transfer budget of this attempt ended before the command could start"
{ [ ! -L "$mark" ] && printf "attempt=%s\nreturns=%s\n" "$attempt" "$retdir" >"$mark" && { [ -z "$wu" ] || printf "use=%s\n" "$wu" >>"$mark"; }; } 2>/dev/null || { rm -f "$mark"; fail "could not record the unreturned marker $mark"; }
setup_step=
# The mirror may stop matching its hash while the command runs; the hash comes back only if no uploaded file changed.
rm -f "$m.hash"
tmp_ready= tmp_created= tmp_launching=
cmdpid= cancel_sig= post_command= post_cleanup= packpid=
post_cancel() {
  [ -z "$post_cleanup" ] || return
  post_cleanup=1
  "$perl" -e "$pl" postcancel "$reg" "$cmdpid" </dev/null >/dev/null 2>&1 &
}
fwd() {
  cancel_sig=$1
  if [ -n "$post_command" ]; then return; fi
  if [ -z "$cmdpid" ]; then
    # The only background job in the runner is the command below. If a trap
    # lands after its launch but before assignment, $! is already its pid.
    if [ -n "${tmp_launching:-}" ] && [ -n "$!" ]; then cmdpid=$!; else tmp_abort_setup; fi
  fi
  # Only the supervisor is signaled: it lists the processes of the run before it passes the signal on.
  kill -s "$1" "$cmdpid" 2>/dev/null || :
}
tmp_abort_setup() {
  trap "" HUP INT TERM
  exec 7>&-
  if [ -n "${tmp_ready:-}" ]; then "$perl" -e "$pl" tmprm "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
  elif [ -n "${tmp_created:-}" ]; then "$perl" -e "$pl" tmpcancel "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :; fi
  [ -z "${mark:-}" ] || rm -f "$mark"
  exit 130
}
trap "fwd HUP" HUP; trap "fwd INT" INT; trap "fwd TERM" TERM
tmp_root=$HOME/.bb-slots/tmp tmp_name=$attempt tmp_folder=$HOME/.bb-slots/tmp/$attempt tmp_lockfile=$HOME/.bb-slots/tmp/$attempt.flock tmp_ready=
tmp_created=
if "$perl" -e "$pl" tmpcreate "$tmp_root" "$tmp_name" >/dev/null 2>&1; then tmp_created=1; fi
# Reserve only a currently closed descriptor. If all candidates are occupied,
# the caller uses the fail-open path rather than consuming a descriptor.
tmp_choose_savefd() {
  tmp_savefd=
  for tmp_candidate in 3 4 5 6; do
    if ! (: <&"$tmp_candidate") 2>/dev/null && ! (: >&"$tmp_candidate") 2>/dev/null; then tmp_savefd=$tmp_candidate; return 0; fi
  done
  return 1
}
tmp_with_saved_stderr() {
  case $tmp_savefd in
    3) "$@" 3>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
    4) "$@" 4>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
    5) "$@" 5>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
    6) "$@" 6>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
  esac
}
tmp_restore_stderr() {
  exec 2>&"$tmp_savefd"
  # The value comes only from the fixed numeric candidate list above.
  eval "exec ${tmp_savefd}>&-"
}
tmp_launch() {
  # Runs in a background subshell, so the PATH of the runner itself stays.
  [ -z "$go_path" ] || PATH=$go_path:$PATH
  if [ -n "$tmp_ready" ]; then
    if [ -n "$reg" ]; then TMPDIR=$tmp_folder exec "$perl" -e "$pl" execreg "$reg" "$@"
    else TMPDIR=$tmp_folder exec "$perl" -e "$pl" exec "$@"; fi
  else
    if [ -n "$reg" ]; then exec "$perl" -e "$pl" execreg "$reg" "$@"
    else exec "$perl" -e "$pl" exec "$@"; fi
  fi
}
tmp_start() {
  if [ -n "$cancel_sig" ]; then
    [ -z "$tmp_ready" ] || exec 7>&-
    [ -z "$tmp_ready" ] || "$perl" -e "$pl" tmprm "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
    [ -z "${mark:-}" ] || rm -f "$mark"
    exit 130
  fi
  [ -n "$nosweep" ] || "$perl" -e "$pl" tmpsweep "$tmp_root" "$tmp_name" 7>&- >/dev/null 2>&1 || :
  go_path=
  if [ -n "$card" ] && [ -n "$tmp_ready" ] && "$perl" -e "$pl" goshim "$tmp_folder" "$card" </dev/null >/dev/null 2>&1 7>&-; then go_path=$tmp_folder/.slots-go; fi
  if [ -n "$cancel_sig" ]; then
    [ -z "$tmp_ready" ] || exec 7>&-
    [ -z "$tmp_ready" ] || "$perl" -e "$pl" tmprm "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
    [ -z "${mark:-}" ] || rm -f "$mark"
    exit 130
  fi
  deadline_expired=
  if expired; then deadline_expired=1; fi
  if [ -n "$cancel_sig" ]; then
    [ -z "$tmp_ready" ] || exec 7>&-
    [ -z "$tmp_ready" ] || "$perl" -e "$pl" tmprm "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
    [ -z "${mark:-}" ] || rm -f "$mark"
    exit 130
  fi
  if [ -n "$deadline_expired" ]; then
    [ -z "$tmp_ready" ] || exec 7>&-
    [ -z "$tmp_ready" ] || "$perl" -e "$pl" tmprm "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
    [ -z "${mark:-}" ] || rm -f "$mark"
    # Once cleanup is complete, a late signal must still beat a retryable failure.
    trap "exit 130" HUP INT TERM
    [ -z "$cancel_sig" ] || exit 130
    setup_step=remote-cwd; fail "the transfer budget of this attempt ended before the command could start"
  fi
  tmp_launching=1
  # The supervisor keeps the mirror lock (fd 9) and closes it in the command.
  tmp_launch "$@" </dev/null &
  cmdpid=$!
  tmp_launching=
  [ -z "$tmp_ready" ] || exec 7>&-
  [ -z "$cancel_sig" ] || fwd "$cancel_sig"
}
tmp_opened=
if [ -n "$tmp_created" ] && [ ! -L "$tmp_lockfile" ] && ( : >>"$tmp_lockfile" ) 2>/dev/null; then
  [ -z "${SLOTS_RUN_TEST_TMP_BEFORE_OPEN:-}" ] || "$SLOTS_RUN_TEST_TMP_BEFORE_OPEN" "$tmp_lockfile"
  tmp_remote_opened() {
    tmp_restore_stderr
    tmp_opened=1
    if "$perl" -e "$pl" lock 7 "$tmp_lockfile" plain >/dev/null 2>&1 && mkdir -m 700 "$tmp_folder" 2>/dev/null; then tmp_ready=1
    else exec 7>&-; fi
    if [ -z "$tmp_ready" ]; then
      "$perl" -e "$pl" tmpcancel "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
      echo "slots-run: per-run temp folder unavailable (setup failed); using the machine temp folder" >&2
    fi
    tmp_start "$@"
  }
  if tmp_choose_savefd && tmp_with_saved_stderr tmp_remote_opened "$@"; then :; fi
fi
if [ -z "$tmp_opened" ]; then
  [ -z "$tmp_created" ] || "$perl" -e "$pl" tmpcancel "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
  echo "slots-run: per-run temp folder unavailable (setup failed); using the machine temp folder" >&2
  tmp_start "$@"
fi
wait "$cmdpid"; rc=$?
while kill -0 "$cmdpid" 2>/dev/null; do wait "$cmdpid"; rc=$?; done
if [ -n "${SLOTS_RUN_TEST_TRANSITION_READY:-}" ]; then
  ( : > "$SLOTS_RUN_TEST_TRANSITION_READY"; while [ ! -e "$SLOTS_RUN_TEST_TRANSITION_RELEASE" ]; do sleep 0.1; done ) &
  wait "$!"
fi
post_command=1
[ -z "$cancel_sig" ] || { post_cancel; exit 130; }
# Packaging runs as a shell job so wait is interruptible by the cancel trap.
(
if [ -n "${SLOTS_RUN_TEST_PACK_READY:-}" ]; then
  : > "$SLOTS_RUN_TEST_PACK_READY"
  while [ ! -e "$SLOTS_RUN_TEST_PACK_RELEASE" ]; do sleep 0.1; done
fi
[ -z "$tmp_ready" ] || "$perl" -e "$pl" tmprm "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
# Before anything is cleaned: did the command change the input copy? Still under its lock.
input=none
if [ -n "$iuse" ]; then
  input=$("$perl" -e "$pl" icheck "$istage/in" "$istage/manifest" 2>/dev/null) || input=unknown
  case $input in same|changed|unknown) ;; *) input=unknown ;; esac
fi
status=failed count=0 bytes=0 parts=0 dirty=1 del=0 delcount=0 delbytes=0
if "$perl" -e "$pl" diff "$m" "$m.snap" "$ret" "$retmax" 2>/dev/null; then
  status=$(sed -n "s/^status=//p" "$ret.info"); count=$(sed -n "s/^count=//p" "$ret.info")
  bytes=$(sed -n "s/^bytes=//p" "$ret.info"); dirty=$(sed -n "s/^dirty=//p" "$ret.info")
  delcount=$(sed -n "s/^delcount=//p" "$ret.info"); delbytes=$(sed -n "s/^delbytes=//p" "$ret.info")
  if [ "$status" = changed ]; then
    status=failed
    # The deletion list travels as its own file, outside the path space of the archive, so no worktree file can collide with it.
    if { [ ! -s "$ret.list" ] || { (cd "$m" && COPYFILE_DISABLE=1 tar --format=pax -cf "$ret.tar" --null -T "$ret.list") 2>/dev/null \
        && gzip -c "$ret.tar" >"$ret.tgz" && split -b 15000000 "$ret.tgz" "$ret.p."; }; } \
      && { [ ! -s "$ret.delraw" ] || { base64 <"$ret.delraw" >"$ret.del" && del=1; }; }; then
      parts=0 status=packed
      for f in "$ret".p.*; do
        [ -e "$f" ] || continue
        parts=$((parts + 1))
        base64 <"$f" >"$ret.$parts" || status=failed
      done
    fi
    [ "$status" = packed ] || { rm -f "$ret".[0-9]* "$ret.del"; del=0; }
  fi
fi
rm -rf "$ret.info" "$ret.list" "$ret.delraw" "$ret.tar" "$ret.tgz" "$ret".p.*
printf "nonce=%s\nstatus=%s\ncount=%s\nbytes=%s\nparts=%s\ndel=%s\ndelcount=%s\ndelbytes=%s\ninput=%s\nended=%s\n" "$nonce" "$status" "$count" "$bytes" "$parts" "$del" "$delcount" "$delbytes" "$input" "$(rnow)" >"$ret.meta.tmp" && mv "$ret.meta.tmp" "$ret.meta"
[ "$dirty" = 0 ] && printf %s "$hash" >"$m.hash"
touch "$mark"
) &
packpid=$!
[ -z "$cancel_sig" ] || { kill -TERM "$packpid" 2>/dev/null || :; post_cancel; exit 130; }
wait "$packpid"
trap "post_cancel; exit 130" HUP INT TERM
[ -z "$cancel_sig" ] || { kill -TERM "$packpid" 2>/dev/null || :; post_cancel; exit 130; }
exit "$rc"
'
# BB Terminal rejects an argument over 10000 characters and a command over 256 elements, and RUNNER and PL together are longer than one argument.
# So both travel as base64 chunks of at most CHUNK_CHARS characters (a multiple of 4), and this short loader puts them back, checks them against
# their SHA-1 and runs RUNNER with the same arguments as before, PL included, in the same process. Its arguments are
# <runner chunk count> <PL chunk count> <RUNNER sha1> <PL sha1> <chunks...> <the RUNNER arguments without PL...>. It holds no single quote.
# Nothing partial is ever run: any failure ends with the setup-failed marker of the nonce, which the wrapper retries locally.
LOADER='
rc=$1 pc=$2 rsum=$3 psum=$4; shift 4
n=$((rc + pc)) nonce= i=0
for a; do i=$((i + 1)); [ "$i" -ne "$((n + 5))" ] || nonce=$a; done
bad() { echo "slots-run: $1" >&2; [ -z "$nonce" ] || echo "slots-run setup-failed $nonce"; exit 69; }
[ "$#" -ge "$((n + 6))" ] || bad "the runner arguments are incomplete"
rb= pb= i=0
for a; do
  i=$((i + 1))
  if [ "$i" -le "$rc" ]; then rb=$rb$a; elif [ "$i" -le "$n" ]; then pb=$pb$a; else break; fi
done
shift "$n"
# The trailing x keeps the final newlines through the command substitution.
runner=$(printf %s "$rb" | base64 -d && echo x) || bad "could not rebuild the runner script"
runner=${runner%x}
pl=$(printf %s "$pb" | base64 -d && echo x) || bad "could not rebuild the helper script"
pl=${pl%x}
[ "$(printf %s "$runner" | shasum | cut -c1-40)" = "$rsum" ] || bad "the runner script did not arrive intact"
[ "$(printf %s "$pl" | shasum | cut -c1-40)" = "$psum" ] || bad "the helper script did not arrive intact"
key=$1 rel=$2 hash=$3 upload=$4 nonce=$5 retmax=$6; shift 6
exec sh -c "$runner" sh "$key" "$rel" "$hash" "$upload" "$nonce" "$retmax" "$pl" "$@"
'
CHUNK_CHARS=8000
TERMINAL_ARG_MAX=10000
TERMINAL_ARGS_MAX=256
# pack_script <text>: sets packed_chunks (the base64 of the text, one chunk per line), packed_count and packed_sum (its SHA-1).
pack_script() {
  packed_sum=$(printf %s "$1" | shasum | cut -c1-40)
  packed_chunks=$(printf %s "$1" | base64 | tr -d '\n\r' | fold -w "$CHUNK_CHARS")
  packed_count=$(printf '%s\n' "$packed_chunks" | wc -l | tr -d ' ')
  [ -n "$packed_sum" ] && [ -n "$packed_chunks" ] && [ "${packed_count:-0}" -gt 0 ]
}
# Validate user selections before acquire, then copy only the same regular files into a private staging tree.
INCLUDE_JS='
const fs = require("node:fs"), path = require("node:path");
const [worktree, temp, phase] = process.argv.slice(1);
const root = fs.realpathSync(worktree);
const stage = path.join(temp, "include-stage");
const previous = path.join(temp, "include-baseline.json");
const choices = fs.readFileSync(path.join(temp, "include-args"), "utf8").split("\0").slice(0, -1);
const selected = new Map(), visited = new Set(), directoryEntries = new Map();
const maxBytes = 64 * 1024 * 1024;
let bytes = 0;
const reject = message => { throw new Error(message); };
const label = rel => JSON.stringify(rel);
const parts = rel => {
  const values = rel.split("/");
  if (!rel || /[\x00-\x1f\x7f]/.test(rel) ||
      values.some(part => !part || part === "." || part === ".." ||
        [".git", "node_modules"].includes(part.toLowerCase()))) {
    reject("invalid path " + label(rel));
  }
  return values;
};
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
function lookup(rel) {
  let file = root;
  const components = parts(rel);
  for (const [index, part] of components.entries()) {
    if (!directoryEntries.has(file)) directoryEntries.set(file, new Set(fs.readdirSync(file)));
    if (!directoryEntries.get(file).has(part)) reject("path does not match an entry on disk: " + label(rel));
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { bigint: true });
    const name = part.toLowerCase();
    if (name === ".env" || name.startsWith(".env.") || name === "credentials.json" ||
        name.endsWith(".pem") || name.endsWith(".key") || (name === "secrets" && stat.isDirectory())) {
      reject("secret-like path " + label(rel));
    }
    if (stat.isSymbolicLink() || fs.realpathSync(file) !== file) reject("symbolic link in " + label(rel));
    if (stat.isDirectory() && fs.existsSync(path.join(file, ".git"))) reject("nested Git checkout in " + label(rel));
    if (index === components.length - 1) return [file, stat];
    if (!stat.isDirectory()) reject("parent is not a directory in " + label(rel));
  }
}
function collect(rel) {
  if (visited.has(rel)) return;
  visited.add(rel);
  const [file, stat] = lookup(rel);
  if (stat.isDirectory()) {
    for (const child of fs.readdirSync(file)) collect(rel + "/" + child);
    return;
  }
  if (!stat.isFile()) reject("not a regular file: " + label(rel));
  bytes += Number(stat.size);
  if (selected.size >= 1000 || bytes > maxBytes) reject("limit is 1000 files and 64 MiB combined");
  selected.set(rel, identity(stat));
}
function copy(rel, signature) {
  const [file, stat] = lookup(rel);
  if (identity(stat) !== signature) reject("path changed: " + label(rel));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (identity(fs.fstatSync(fd, { bigint: true })) !== signature) reject("path changed: " + label(rel));
    const data = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < data.length) {
      const read = fs.readSync(fd, data, offset, data.length - offset, null);
      if (!read) reject("file was truncated: " + label(rel));
      offset += read;
    }
    if (identity(fs.fstatSync(fd, { bigint: true })) !== signature ||
        identity(lookup(rel)[1]) !== signature) reject("file changed while reading: " + label(rel));
    const destination = path.join(stage, rel);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, data, { mode: Number(stat.mode & 0o777n) });
    fs.chmodSync(destination, Number(stat.mode & 0o777n));
  } finally { fs.closeSync(fd); }
}
try {
  for (const choice of choices) collect(choice.replace(/^\.\//, "").replace(/\/$/, ""));
  const entries = [...selected].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const snapshot = JSON.stringify(entries);
  if (phase === "check") fs.writeFileSync(previous, snapshot);
  else {
    if (snapshot !== fs.readFileSync(previous, "utf8")) reject("selected files changed after validation");
    for (const [rel, signature] of entries) copy(rel, signature);
    fs.writeFileSync(path.join(temp, "include-files"), entries.map(([rel]) => rel + "\n").join(""));
  }
} catch (error) {
  console.error("slots-run: --include uses paths relative to the worktree root: " + error.message);
  process.exitCode = 1;
}
'
# Validate each --input, plan the argument rewrite, copy the used inputs into a private staging tree and check that copy. Phases: check, stage, verify.
INPUT_JS='
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const [temp, phase] = process.argv.slice(1);
const cwd = process.cwd();
const token = process.env.SLOTS_INPUT_TOKEN || "";
const maxFiles = Math.min(1000, Number(process.env.SLOTS_RUN_INPUT_MAX_FILES) || 1000);
const maxBytes = Math.min(10485760, Number(process.env.SLOTS_RUN_INPUT_MAX_BYTES) || 10485760);
const maxEntries = 4000;
const write = (name, text) => fs.writeFileSync(path.join(temp, name), text);
class Refusal extends Error { constructor(code, message) { super(message); this.code = code; } }
const refuse = (code, message) => { throw new Refusal(code, message); };
const label = JSON.stringify;
let enabled = false, approved = [], bound = "";
try {
  const data = JSON.parse(fs.readFileSync(path.join(temp, "input-config"), "utf8")).data;
  enabled = data.values.inputTransport === "on";
  approved = String(data.values.inputRoots || "").split(",").map(item => item.trim()).filter(Boolean);
  // Where BB keeps this caller thread storage, from the server (its data folder and the thread the CLI call came from); empty when it cannot say.
  bound = typeof data.threadStorage === "string" ? data.threadStorage : "";
} catch {}
// An operator folder is for staging copies only: never a bare or shallow folder, a hidden or secret-like name, the home or a temporary
// folder (or a parent of one), BB data or the folder of all sessions, nor a Git checkout. The server checks the same rule when the setting is written.
const rootPart = part => part.startsWith(".") || /\.(pem|key|p12|pfx|keystore|jks)$/.test(part.toLowerCase()) || /secret|passw(or)?d|credential|api[-_]?key|private[-_]?key|(^|[^a-z])token([^a-z]|$)/.test(part.toLowerCase());
const within = (inner, outer) => inner === outer || inner.startsWith(outer + "/");
const realOf = file => { try { return fs.realpathSync(file); } catch { return undefined; } };
let sessions = "";
function rootBad(item) {
  if (!path.isAbsolute(item) || path.resolve(item) !== item || /[\x00-\x1f\x7f]/.test(item) || item.split("/").length < 3 || realOf(item) !== item) return true;
  if (item.split("/").some(part => part && rootPart(part))) return true;
  const home = process.env.HOME;
  for (const anchor of ["/tmp", "/var/tmp", "/var/folders", home, process.env.TMPDIR]) if (anchor) for (const form of new Set([anchor, realOf(anchor)])) if (form && within(form, item)) return true;
  for (const anchor of [home && path.join(home, ".bb"), sessions]) if (anchor) for (const form of new Set([anchor, realOf(anchor)])) if (form && (within(form, item) || within(item, form))) return true;
  for (let dir = item; ; dir = path.dirname(dir)) { if (fs.existsSync(path.join(dir, ".git"))) return true; if (dir === "/") break; }
  return false;
}
// Where the export folder of the caller may be named: the lexical spelling of its thread storage is an alias of the real one, mapped before any check below it.
const aliases = [];
const canon = abs => { for (const [from, to] of aliases) if (within(abs, from)) return to + abs.slice(from.length); return abs; };
// The caller own export folder, confirmed by the BB server (the same real folder as its data folder, thread-storage and this thread) and by the thread
// context (the folder is named after the thread); with no answer from the server there is no automatic folder. The operator-approved folders are checked on their own.
function trustedRoots() {
  const list = [];
  const storage = process.env.BB_THREAD_STORAGE, id = process.env.BB_THREAD_ID;
  if (storage && id) {
    try {
      const real = fs.realpathSync(storage);
      if (path.isAbsolute(bound) && fs.realpathSync(bound) === real && path.basename(real) === id && path.basename(path.dirname(real)) === "thread-storage") {
        list.push({ root: path.join(real, "slots-inputs"), cls: "thread-storage" });
        sessions = path.dirname(real);
        if (path.resolve(storage) !== real) aliases.push([path.resolve(storage), real]);
      }
    } catch {}
  }
  for (const item of approved) if (!rootBad(item)) list.push({ root: item, cls: "approved-root" });
  return list;
}
const secretLike = (lower, stat) => lower === ".env" || lower.startsWith(".env.") || /\.(pem|key|p12|pfx|keystore|jks)$/.test(lower) ||
  ["credentials", "credentials.json", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".npmrc", ".netrc"].includes(lower) ||
  (lower === "secrets" && stat.isDirectory()) || /secret|passw(or)?d|credential|api[-_]?key|private[-_]?key|(^|[^a-z])token([^a-z]|$)/.test(lower);
// One component or entry: a link, a secret-like name, a hidden name (Git metadata and tool configuration included) or a special file is never carried.
function vet(name, stat, shown) {
  if (/[\x00-\x1f\x7f]/.test(name)) refuse("unsafe-source", "control character in a name");
  if (stat.isSymbolicLink()) refuse("symlink", "symbolic link at " + label(shown));
  if (secretLike(name.toLowerCase(), stat)) refuse("credential", "secret-like name at " + label(shown));
  if (name.startsWith(".")) refuse("unsafe-source", "hidden name at " + label(shown));
  if (!stat.isFile() && !stat.isDirectory()) refuse("unsafe-source", "not a regular file or folder: " + label(shown));
  if (stat.isFile() && stat.nlink > 1n) refuse("symlink", "hard link at " + label(shown));
}
const identity = stat => [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
const lstat = file => { try { return fs.lstatSync(file, { bigint: true }); } catch { return refuse("unsafe-source", "missing or unreadable: " + label(file)); } };
function locate(choice, roots) {
  if (!choice || /[\x00-\x1f\x7f]/.test(choice) || choice.split("/").includes("..")) refuse("unsafe-source", "invalid path " + label(choice));
  const abs = canon(path.resolve(cwd, choice));
  const hit = roots.find(item => abs.startsWith(item.root + "/"));
  if (!hit) refuse("not-export", "not inside your slots-inputs folder in thread storage or an approved input folder: " + label(choice));
  const top = lstat(hit.root);
  if (top.isSymbolicLink() || !top.isDirectory()) refuse("symlink", "export folder is not a plain folder");
  let current = hit.root, stat = top;
  const parts = abs.slice(hit.root.length + 1).split("/");
  parts.forEach((part, index) => {
    current = path.join(current, part); stat = lstat(current); vet(part, stat, current);
    if (index < parts.length - 1 && !stat.isDirectory()) refuse("unsafe-source", "parent is not a folder at " + label(current));
  });
  return { abs, cls: hit.cls, stat };
}
// Every entry of one input, sorted, with its identity; counts files and bytes against the limits.
function collect(abs, stat, totals) {
  const entries = [];
  const visit = (rel, file, st) => {
    if (entries.length >= maxEntries) refuse("limit", "more than " + maxEntries + " entries");
    if (st.isDirectory()) {
      entries.push({ rel, type: "d", mode: Number(st.mode & 0o777n), sig: identity(st) });
      for (const child of fs.readdirSync(file).sort()) { const childFile = path.join(file, child); const childStat = lstat(childFile); vet(child, childStat, childFile); visit(rel + "/" + child, childFile, childStat); }
      return;
    }
    totals.files++; totals.bytes += Number(st.size);
    if (totals.files > maxFiles || totals.bytes > maxBytes) refuse("limit", "limit is " + maxFiles + " files and " + maxBytes + " bytes combined");
    entries.push({ rel, type: "f", size: Number(st.size), mode: Number(st.mode & 0o777n), sig: identity(st) });
  };
  visit(path.basename(abs), abs, stat);
  return entries;
}
const outputOption = /^(o|out|output|outdir|out-dir|output-dir|output-file|report|report-file|report-dir)$/;
const optionName = option => option.replace(/^-+/, "");
function plan() {
  const roots = trustedRoots();
  const declared = [...new Set(fs.readFileSync(path.join(temp, "input-args"), "utf8").split("\0").slice(0, -1))];
  const found = declared.map(choice => locate(choice, roots));
  // One export per tree: a declared path inside another declared folder rides with it.
  const unique = found.filter((item, index) => found.findIndex(other => other.abs === item.abs) === index)
    .filter(item => !found.some(other => other.abs !== item.abs && other.stat.isDirectory() && item.abs.startsWith(other.abs + "/")));
  const argv = fs.readFileSync(path.join(temp, "argv0"), "utf8").split("\0").slice(0, -1);
  const used = new Set(), rewrites = new Map();
  argv.forEach((arg, index) => {
    const forms = [{ value: arg, option: null }];
    const m = index > 0 ? /^(--?[A-Za-z][^=]*)=(.*)$/.exec(arg) : null;
    if (m) forms.push({ value: m[2], option: m[1] });
    for (const form of forms) {
      if (!form.value.includes("/") || form.value.split("/").includes("..")) continue;
      const abs = canon(path.resolve(cwd, form.value));
      const k = unique.findIndex(item => abs === item.abs || abs.startsWith(item.abs + "/"));
      if (k < 0) continue;
      // An output or report is refused whether or not it exists yet: a report not written so far lies under a declared folder too.
      if ((form.option && outputOption.test(optionName(form.option))) || (index > 0 && !form.option && outputOption.test(optionName(argv[index - 1])) && argv[index - 1].startsWith("-") && !argv[index - 1].includes("="))) refuse("output", "argument " + (index + 1) + " is an output or report option; results must be written inside the worktree");
      // Exactly named but not there: nothing to read, so it is a place to write (the output case), never an opaque string.
      if (abs !== unique[k].abs) { try { fs.lstatSync(abs); } catch (error) { refuse(error && error.code === "ENOENT" ? "output" : "unsafe-source", error && error.code === "ENOENT" ? "argument " + (index + 1) + " names a path under a declared folder that does not exist; results must be written inside the worktree" : "an argument path under a declared folder cannot be checked"); } }
      used.add(k);
      rewrites.set(index + 1, (form.option ? form.option + "=" : "") + token + "/in/" + k + "/" + path.basename(unique[k].abs) + abs.slice(unique[k].abs.length));
      break;
    }
  });
  // A declared input named inside a longer argument (a shell or interpreter string, a joined list, a flag glued to its path) is never rewritten and never parsed:
  // refuse it, so the run keeps its arguments and stays local. Only an exact argument, executable or --option=value is rewritten.
  const named = arg => unique.some(item => {
    for (let at = arg.indexOf(item.abs); at >= 0; at = arg.indexOf(item.abs, at + 1)) { const next = arg[at + item.abs.length]; if (next === undefined || !/[A-Za-z0-9_.-]/.test(next)) return true; }
    return arg.split(/[\s\x27"`=:,;|&()<>]+/).some(token => token.includes("/") && [canon(path.resolve(cwd, token))].some(abs => abs === item.abs || abs.startsWith(item.abs + "/")));
  });
  argv.forEach((arg, index) => { if (!rewrites.has(index + 1) && named(arg)) refuse("shell-string", "a declared input is named inside an argument that is not exactly its path, which is never rewritten"); });
  return { unique, used, rewrites, classes: [...new Set(unique.filter((item, k) => used.has(k)).map(item => item.cls))] };
}
function snapshot(p) {
  const totals = { files: 0, bytes: 0 };
  const trees = [...p.used].sort((a, b) => a - b).map(k => ({ k, abs: p.unique[k].abs, entries: collect(p.unique[k].abs, p.unique[k].stat, totals) }));
  return { trees, totals };
}
function hashFile(file) {
  const h = crypto.createHash("sha256"), fd = fs.openSync(file, "r"), buffer = Buffer.alloc(1 << 20);
  try { for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) h.update(buffer.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest("hex");
}
function copyTree(tree, stageRoot, sums) {
  for (const entry of tree.entries) {
    const source = path.join(path.dirname(tree.abs), entry.rel), destination = path.join(stageRoot, "in", String(tree.k), entry.rel);
    const stat = lstat(source);
    if (identity(stat) !== entry.sig) refuse("unsafe-source", "an input changed after it was checked");
    if (entry.type === "d") { fs.mkdirSync(destination, { recursive: true, mode: 0o700 }); continue; }
    const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      if (identity(fs.fstatSync(fd, { bigint: true })) !== entry.sig) refuse("unsafe-source", "an input changed after it was checked");
      const data = Buffer.alloc(entry.size);
      let offset = 0;
      while (offset < data.length) { const read = fs.readSync(fd, data, offset, data.length - offset, null); if (!read) refuse("unsafe-source", "an input was truncated"); offset += read; }
      if (identity(fs.fstatSync(fd, { bigint: true })) !== entry.sig || identity(lstat(source)) !== entry.sig) refuse("unsafe-source", "an input changed while it was copied");
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      fs.writeFileSync(destination, data, { mode: entry.mode });
      fs.chmodSync(destination, entry.mode);
      sums["in/" + tree.k + "/" + entry.rel] = crypto.createHash("sha256").update(data).digest("hex");
    } finally { fs.closeSync(fd); }
  }
}
try {
  if (phase === "check") {
    if (!enabled) { write("input-state", "enabled=0\n"); process.exit(0); }
    let state;
    try {
      const p = plan();
      const shot = snapshot(p);
      write("input-plan.json", JSON.stringify({ used: [...p.used], snapshot: shot.trees }));
      for (const [index, value] of p.rewrites) write("argrw-" + index, value);
      state = "enabled=1\nmatched=" + [...p.rewrites.keys()].join(" ") + "\nfiles=" + shot.totals.files + "\nbytes=" + shot.totals.bytes + "\nclasses=" + p.classes.join(",") + "\nunused=" + (p.unique.length - p.used.size) + "\n";
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      console.error("slots-run: --input not carried (" + error.code + "): " + error.message);
      state = "enabled=1\nrefused=" + error.code + "\n";
    }
    write("input-state", state);
  } else if (phase === "stage") {
    const p = plan();
    const shot = snapshot(p);
    if (JSON.stringify(shot.trees) !== JSON.stringify(JSON.parse(fs.readFileSync(path.join(temp, "input-plan.json"), "utf8")).snapshot)) refuse("unsafe-source", "the inputs changed after they were checked");
    const stageRoot = path.join(temp, "input-stage"), sums = {};
    fs.mkdirSync(path.join(stageRoot, "in"), { recursive: true, mode: 0o700 });
    for (const tree of shot.trees) copyTree(tree, stageRoot, sums);
    write("input-sums.json", JSON.stringify(sums));
  } else if (phase === "verify") {
    const sums = JSON.parse(fs.readFileSync(path.join(temp, "input-sums.json"), "utf8"));
    const root = path.join(temp, "input-stage");
    const seen = new Set();
    const walk = rel => { for (const name of fs.readdirSync(path.join(root, rel))) { const r = rel + "/" + name, st = fs.lstatSync(path.join(root, r)); if (st.isDirectory()) walk(r); else if (st.isFile()) seen.add(r); else refuse("unsafe-source", "unexpected entry in the staged copy"); } };
    walk("in");
    if (seen.size !== Object.keys(sums).length || [...seen].some(r => sums[r] !== hashFile(path.join(root, r)))) refuse("unsafe-source", "the staged copy differs from what was checked");
  }
} catch (error) {
  // A refusal after the grant (a source that changed, a copy that fails its check) names its code for the wrapper to record.
  if (error instanceof Refusal && phase !== "check") write("input-state", "enabled=1\nrefused=" + error.code + "\n");
  console.error("slots-run: --input" + (error instanceof Refusal ? " not carried (" + error.code + "): " : ": ") + error.message);
  process.exitCode = 1;
}
'
# Local side: what every path that may come back looked like before the run (type, content hash or link target).
BASE_JS='
const fs=require("fs"),cr=require("crypto"),path=require("path");
const [root,files,ign,out,cap,includeDir,includeFiles]=process.argv.slice(1);
const included=includeFiles&&fs.existsSync(includeFiles)?new Set(fs.readFileSync(includeFiles,"utf8").split("\n")):new Set();
const source=rel=>path.join(included.has(rel)?includeDir:root,rel);
const skip=p=>p.split("/").some(s=>s==="node_modules"||s===".git");
const hashFile=p=>{const h=cr.createHash("sha256"),fd=fs.openSync(p,"r"),b=Buffer.alloc(1<<20);try{for(let n;(n=fs.readSync(fd,b,0,b.length,null))>0;)h.update(b.subarray(0,n))}finally{fs.closeSync(fd)}return h.digest("hex")};
const stat=rel=>{try{return fs.lstatSync(source(rel))}catch{return null}};
const mk=(rel,st,hash)=>{const p=source(rel);if(st.isSymbolicLink())return["l",fs.readlinkSync(p)];if(!st.isFile())return null;try{return["f",hash?hashFile(p):null]}catch{return["f",null]}};
const res=Object.create(null);
for(const rel of fs.readFileSync(files,"utf8").split("\n").filter(Boolean)){const st=stat(rel);const e=st&&mk(rel,st,true);if(e)res[rel]=e}
const ig=fs.readFileSync(ign,"utf8").split("\0").filter(r=>r&&!skip(r)&&!(r in res));
const sts=ig.map(stat);let total=0;for(const st of sts)if(st&&st.isFile())total+=st.size;
const hash=total<=Number(cap);
ig.forEach((rel,i)=>{const e=sts[i]&&mk(rel,sts[i],hash);if(e)res[rel]=e});
fs.writeFileSync(out,JSON.stringify(res));
'
# Local side: refuse a tar archive that holds a link the mirror on another host could not use: an absolute target, a target that leaves the tree
# (symlinks in the middle of a chain followed inside the archive), a loop, or a hard link to a path the archive does not hold. Exit 1: such a link
# (named on stderr); 2: the archive could not be read. Headers are read one at a time; only PAX and GNU name records are held in memory.
ARCHIVE_JS='
const fs=require("fs");
const file=process.argv[1],LIMIT=1048576;
const esc=s=>s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\]/g,c=>c==="\\"?"\\\\":"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0"));
const stop=m=>{console.error("slots-run: could not check the archive before sending it: "+m);process.exit(2)};
const fd=fs.openSync(file,"r"),total=fs.fstatSync(fd).size,head=Buffer.alloc(512);
const readAt=(buf,n,at)=>{for(let got=0;got<n;){const r=fs.readSync(fd,buf,got,n-got,at+got);if(!r)stop("truncated archive");got+=r}};
// Names and targets stay byte strings (latin1: one character per byte), so two different byte sequences are never merged by decoding.
const str=(b,o,n)=>{let e=o;while(e<o+n&&b[e]!==0)e++;return b.toString("latin1",o,e)};
const num=(b,o,n)=>{
  if(b[o]&128){let v=BigInt(b[o]&127);for(let i=o+1;i<o+n;i++)v=v*256n+BigInt(b[i]);return v}
  const s=b.toString("latin1",o,o+n).replace(/[\0 ]+$/,"").replace(/^ +/,"");
  if(!/^[0-7]*$/.test(s))stop("bad number in a tar header");
  return BigInt("0o"+(s||"0"))};
const pax=b=>{const r=Object.create(null);let i=0;while(i<b.length){const sp=b.indexOf(32,i),len=Number(b.toString("latin1",i,sp<0?i:sp));
  if(sp<0||!(len>sp-i+1)||i+len>b.length||b[i+len-1]!==10)stop("bad PAX record");
  const kv=b.toString("latin1",sp+1,i+len-1),eq=kv.indexOf("=");if(eq<0)stop("bad PAX record");r[kv.slice(0,eq)]=kv.slice(eq+1);i+=len}return r};
const parts=p=>p.split("/").filter(c=>c!==""&&c!==".");
// The names of the archive are read twice, once for each kind of host the files may land on. A case-sensitive host looks every name up byte
// for byte. A macOS host looks names up without regard to canonical Unicode form or letter case (full case folding, but not the Turkic dotless
// i, which stays its own letter); a name that is not valid UTF-8 cannot exist on such a volume and is compared byte for byte there too, and a
// leading U+FEFF is part of the name. A link is refused when either reading says it cannot be followed, and on the macOS reading a link whose
// path matches another path only by that folding is refused as ambiguous.
const dec=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
const DOTLESS=String.fromCharCode(305);
const fold1=t=>[...t].map(ch=>ch===DOTLESS?ch:ch.toUpperCase().toLowerCase()).join("");
const folded=c=>{let u;try{u=dec.decode(Buffer.from(c,"latin1"))}catch{return "\u0000"+c}return fold1(fold1(u.normalize("NFD"))).normalize("NFD")};
const show=t=>{try{return dec.decode(Buffer.from(t,"latin1"))}catch{return t}};
const ents=[];

let pos=0,px,gn,gt;
for(;;){
  if(pos+512>total)stop("truncated archive");
  readAt(head,512,pos);
  if(head.every(x=>x===0))break;
  let sum=0,sign=0;for(let i=0;i<512;i++){const v=i>=148&&i<156?32:head[i];sum+=v;sign+=v>127?v-256:v}
  const want=Number(num(head,148,8));
  if(want!==sum&&want!==sign)stop("bad tar header checksum");
  const type=head[156]===0?"0":String.fromCharCode(head[156]),meta="xgLK".includes(type);
  let size=num(head,124,12),name=str(head,0,100),target=str(head,157,100);
  if(head.toString("latin1",257,263)==="ustar\0"){const pre=str(head,345,155);if(pre)name=pre+"/"+name}
  pos+=512;
  if(!meta&&(type==="1"||type==="2"))size=0n;
  else if(!meta&&px&&px.size!==undefined){if(!/^\d+$/.test(px.size))stop("bad PAX size");size=BigInt(px.size)}
  if(size>BigInt(total))stop("truncated archive");
  const n=Number(size),span=Math.ceil(n/512)*512;
  if(pos+span>total)stop("truncated archive");
  if(meta){
    if(n>LIMIT)stop("oversized header record");
    const b=Buffer.alloc(n);if(n)readAt(b,n,pos);
    if(type==="x")px=pax(b);else if(type==="L")gn=str(b,0,n);else if(type==="K")gt=str(b,0,n);
  }else{
    if(px&&px.path!==undefined)name=px.path;else if(gn!==undefined)name=gn;
    if(px&&px.linkpath!==undefined)target=px.linkpath;else if(gt!==undefined)target=gt;
    px=gn=gt=undefined;
    const p=parts(name);if(p.includes(".."))stop("a path with .. in the archive");
    const key=p.join("/");
    if(type==="1"||type==="2"){if(!key)stop("a link without a name");if(type==="2"&&target==="")stop("a symlink without a target");ents.push([type,key,target])}
    else if(key)ents.push([type,key,""]);
  }
  pos+=span;
}
if(px||gn||gt)stop("a name record without an entry");
// One reading of the archive: comp maps a name component to the name the host compares it by; macOS also refuses an ambiguous path.
const analyze=(comp,macos)=>{
  const fkey=k=>k.split("/").map(comp).join("/");
  // The most links a chain may have, the starting link included. A lookup that crosses more than 32 links on macOS or 40 on Linux ends in ELOOP, and
  // the links of the directories above the tree count too: measured with real tar and open(), a chain of 32 links resolves from a real path but not
  // from one under a symlinked directory such as /tmp or /var, so one link is kept in reserve. A walk that comes back to a state it was already
  // in is a loop; one that only runs out of this budget is too deep a chain, and is named that.
  const LINKS=macos?31:39;
  const names=new Set(),links=new Map(),kinds=new Map(),syms=[],bad=[],spell=new Map(),symKeys=new Map();
  // symKeys holds each spelling of a link with its target text; two spellings of one link that read the same target from the same folded
  // directory resolve to the same place, so they are harmless and not refused.
  const claim=(key,isLink,target)=>{if(!macos)return;const c=key.split("/");let at="";
    for(let i=0;i<c.length;i++){at=at?at+"/"+c[i]:c[i];const f=fkey(at),set=spell.get(f)||new Set(),mine=isLink&&i===c.length-1;
      for(const o of set)if(o!==at&&(mine||symKeys.has(o))&&!(mine&&symKeys.get(o)===target)){
        // Name the link entry itself with its target: the new entry when it is a link, otherwise the link o that a path of the new entry goes through.
        if(mine)bad.push([key,target,"its path matches "+(symKeys.has(o)?"the link "+show(o)+" -> "+show(symKeys.get(o)):show(o))+" apart from letter case or Unicode form"]);
        else bad.push([o,symKeys.get(o),"the path "+show(key)+" matches it apart from letter case or Unicode form"]);
        i=c.length;break}
      set.add(at);spell.set(f,set)}
    if(isLink)symKeys.set(key,target)};
  // What each path holds, as the file system would answer: d a directory (also implied by a longer path), f anything that is not a directory,
  // x contested: two spellings of one name disagree, so the walk treats it as a directory rather than let a file hide one; a contested name stays
  // contested whatever entry comes next. A link is in links.
  const setKind=(key,k)=>{const f=fkey(key),o=kinds.get(f);kinds.set(f,o&&o.k==="x"?o:o&&o.k!==k&&o.s!==key?{k:"x",s:key}:{k,s:key})};
  const unkind=f=>{const o=kinds.get(f);if(!o||o.k!=="x")kinds.delete(f)};
  const kindOf=key=>(kinds.get(fkey(key))||{}).k;
  // A path the archive holds twice must not hide a link: the later entry would replace it in this table, and the file system could have kept either.
  // Two links with one target are the same entry; any other pair that involves a link is refused.
  const held=new Map();
  const again=(key,link,t)=>{const o=held.get(key);held.set(key,{link,t});
    if(o&&(o.link||link)&&!(o.link&&link&&o.t===t))bad.push([key,link?t:o.t,"the archive holds this path twice and the entries differ, one of them a link"])};
  const implied=key=>{const c=key.split("/");let at="";for(let i=0;i<c.length-1;i++){at=at?at+"/"+c[i]:c[i];if(!links.has(fkey(at)))setKind(at,"d")}};
  for(const [type,key,target] of ents){
    const f=fkey(key);
    if(type==="2"){again(key,true,target);claim(key,true,target);syms.push([key,target]);links.set(f,target);unkind(f);names.add(key);implied(key)}
    else if(type==="1"){const tk=parts(target).join("/");
      if(target.startsWith("/")||!names.has(tk))bad.push([key,target,"hard link to a path the archive does not hold"]);
      // On a macOS host the name and its target are one name: extracting the entry removes the original first and then has nothing to link to.
      else if(macos&&f===fkey(tk))bad.push([key,target,"a hard link whose name matches its target apart from letter case or Unicode form"]);
      else{const t=links.get(fkey(tk));
        // A hard link to a symlink is a symlink of its own, with the same target text read from its own directory.
        if(t!==undefined){again(key,true,t);claim(key,true,t);syms.push([key,t]);links.set(f,t);unkind(f)}
        else{again(key,false);claim(key,false);links.delete(f);setKind(key,kindOf(tk)||"f")}}
      names.add(key);implied(key)}
    else{again(key,false);claim(key,false);names.add(key);links.delete(f);setKind(key,type==="5"||type==="D"?"d":"f");implied(key)}
  }
  // Walk a path inside the archive the way a file system would: a symlink met on the way is replaced by its target, and a path that goes on past
  // a name that is not a directory fails there (ENOTDIR): null, a link that resolves nowhere, which cannot leave the tree or loop.
  const walk=(cur,queue,hops)=>{queue=queue.slice();while(queue.length){const c=queue.shift();if(c===""||c===".")continue;
    if(c===".."){if(!cur.length)return "its target leaves the tree";cur.pop();continue}
    cur.push(c);const k=cur.join("/"),t=links.get(fkey(k));
    if(t!==undefined){const st=fkey(k)+"\0"+queue.join("/");if(hops.seen.has(st))return "its target loops";hops.seen.add(st);if(++hops.n>LINKS)return "its path crosses more than "+LINKS+" links in a row";cur.pop();if(t.startsWith("/"))return "an absolute target";queue.unshift(...t.split("/"))}
    else if(kindOf(k)==="f"&&queue.length)return null}return ""};
  const seen=new Set();
  for(const [key,t] of syms){
    const fk=fkey(key);if(links.get(fk)!==t||seen.has(fk))continue;seen.add(fk);
    const hops={n:1,seen:new Set()},cur=[];
    let why="an absolute target";
    if(!t.startsWith("/")){why=walk(cur,key.split("/").slice(0,-1),hops);if(why===null)continue;if(!why){why=walk(cur,t.split("/"),hops);if(why===null)continue}}
    if(why)bad.push([key,t,why]);
  }
  return bad};
const bad=[],told=new Set();
for(const [comp,macos] of [[c=>c,false],[folded,true]])for(const b of analyze(comp,macos)){const id=b.join("\0");if(!told.has(id)){told.add(id);bad.push(b)}}
if(bad.length){
  console.error("slots-run: not sending the worktree: it holds a link the other host could not follow");
  for(const [k,t,w] of bad.slice(0,10))console.error("slots-run:   "+esc(show(k))+(t===""?"":" -> "+esc(show(t)))+" ("+esc(w)+")");
  if(bad.length>10)console.error("slots-run:   and "+(bad.length-10)+" more");
  console.error("slots-run: exclude an untracked link with a rule without a trailing slash in .git/info/exclude (for example node_modules), remove or replace the link, or run the underlying command locally without slots-run; an ignore rule does not apply to a tracked link");
  process.exit(1);
}
'
# Local side: check the returned archive completely, then apply it without overwriting anything changed here during the run.
APPLY_JS='
const fs=require("fs"),cr=require("crypto"),zlib=require("zlib"),cp=require("child_process"),path=require("path");
const [rootArg,baseF,filesF,delF,countS,bytesS,delCountS,delBytesS,machine,mirror,...parts]=process.argv.slice(1);
const clean=s=>String(s).replace(/[\u0000-\u001f\u007f]/g,"?");
const list=a=>(a.length>20?a.slice(0,20).map(clean).join(", ")+" and "+(a.length-20)+" more":a.map(clean).join(", "));
const bad=m=>{console.error("slots-run: rejected the files from "+machine+": "+m+"; nothing was written");process.exit(3)};
const root=fs.realpathSync(rootArg);
const base=new Map(Object.entries(JSON.parse(fs.readFileSync(baseF,"utf8"))));
// Only files that were uploaded can be deleted by the other machine; the baseline also lists ignored files, so it cannot vouch for a deletion.
const uploaded=new Set(fs.readFileSync(filesF,"utf8").split("\n").filter(Boolean));
const count=Number(countS),bytes=Number(bytesS),delCount=Number(delCountS),delBytes=Number(delBytesS);
for(const n of [count,bytes,delCount,delBytes])if(!Number.isSafeInteger(n)||n<0)bad("the announced counts are unreadable");
let buf;
try{buf=!parts.length?Buffer.alloc(0):zlib.gunzipSync(Buffer.concat(parts.map(f=>Buffer.from(fs.readFileSync(f,"latin1"),"base64"))),{maxOutputLength:bytes+(count+1)*8192+20480})}catch(e){bad("unreadable archive ("+e.message+")")}
const str=(b,s,l)=>{let e=s;while(e<s+l&&b[e]!==0)e++;return b.toString("utf8",s,e)};
const oct=(b,s,l)=>{if(b[s]&0x80)bad("unsupported size field");const t=b.toString("ascii",s,s+l).replace(/\0.*$/s,"").trim();return t?parseInt(t,8):0};
const okPath=p=>typeof p==="string"&&p!==""&&!p.includes("\0")&&!p.startsWith("/")&&p.split("/").every(s=>s!==""&&s!=="."&&s!==".."&&s!==".git"&&s!=="node_modules");
const entries=new Map();let deleted=[],off=0,pax=null,total=0;
while(off+512<=buf.length){
  const h=buf.subarray(off,off+512);
  if(h.every(x=>x===0))break;
  let sum=0;for(let i=0;i<512;i++)sum+=(i>=148&&i<156)?32:h[i];
  if(sum!==oct(h,148,8))bad("bad tar header");
  const type=String.fromCharCode(h[156]||48);
  let size=oct(h,124,12);
  let name=str(h,0,100);
  if(h.toString("ascii",257,262)==="ustar"){const pre=str(h,345,155);if(pre)name=pre+"/"+name}
  let link=str(h,157,100);
  const mode=oct(h,100,8);
  off+=512;
  if(type==="x"){
    const d=buf.subarray(off,off+size);pax={};let p=0;
    while(p<d.length){const sp=d.indexOf(32,p);const len=Number(d.toString("ascii",p,sp));if(!(len>0)||p+len>d.length)bad("bad pax record");const rec=d.toString("utf8",sp+1,p+len-1);const eq=rec.indexOf("=");pax[rec.slice(0,eq)]=rec.slice(eq+1);p+=len}
    off+=Math.ceil(size/512)*512;continue;
  }
  if(pax){if(pax.path!=null)name=pax.path;if(pax.linkpath!=null)link=pax.linkpath;if(pax.size!=null)size=Number(pax.size);pax=null}
  if(off+size>buf.length)bad("truncated archive");
  const data=buf.subarray(off,off+size);off+=Math.ceil(size/512)*512;
  if(type!=="0"&&type!=="2")bad("unsupported entry type "+type+" for "+clean(name));
  if(!okPath(name))bad("unsafe path "+clean(name));
  if(entries.has(name))bad("duplicate path "+clean(name));
  if(type==="2"&&!link)bad("empty link target for "+clean(name));
  if(type==="0")total+=size;
  entries.set(name,type==="2"?{kind:"l",link}:{kind:"f",data,mode:mode&0o777});
}
const delBuf=Buffer.from(fs.readFileSync(delF,"latin1"),"base64");
deleted=delBuf.toString("utf8").split("\0").filter(Boolean);
// What came back must be exactly what the runner announced, entry for entry and byte for byte, before the first write: a record that was cut short
// would otherwise apply what it still holds and be reported as complete.
if(entries.size!==count)bad(entries.size>count?"more entries than announced":"fewer entries than announced");
if(total!==bytes-delBytes)bad(total>bytes-delBytes?"more data than announced":"less data than announced");
if(delBuf.length!==delBytes||deleted.length!==delCount||(delBuf.length&&delBuf[delBuf.length-1]!==0))bad("the deletion record does not match what was announced");
for(const p of deleted){if(!okPath(p)||entries.has(p))bad("unsafe deleted path "+clean(p));if(!uploaded.has(p))bad("deleted path was never uploaded: "+clean(p))}
for(const p of entries.keys()){const segs=p.split("/");for(let i=1;i<segs.length;i++)if(entries.has(segs.slice(0,i).join("/")))bad("entry below another entry: "+clean(p))}
const hashOf=p=>{const h=cr.createHash("sha256"),fd=fs.openSync(p,"r"),b=Buffer.alloc(1<<20);try{for(let n;(n=fs.readSync(fd,b,0,b.length,null))>0;)h.update(b.subarray(0,n))}finally{fs.closeSync(fd)}return h.digest("hex")};
const cur=abs=>{try{const st=fs.lstatSync(abs);if(st.isSymbolicLink())return["l",fs.readlinkSync(abs)];if(st.isFile())return["f",hashOf(abs)];return["d"]}catch(e){if(e.code==="ENOENT"||e.code==="ENOTDIR")return null;throw e}};
const parents=(rel,create)=>{let c=root;for(const s of rel.split("/").slice(0,-1)){c=path.join(c,s);let st;try{st=fs.lstatSync(c)}catch(e){if(e.code!=="ENOENT")return"file";if(!create)return"ok";fs.mkdirSync(c);continue}if(st.isSymbolicLink())return"link";if(!st.isDirectory())return"file"}return"ok"};
const same=(a,b)=>a&&b&&a[0]===b[0]&&a[1]===b[1];
// A returned path is written only if nothing there changed since the baseline; a path missing at both times counts as unchanged.
const free=(rel,abs)=>{const b=base.get(rel);const c=cur(abs);return b===undefined?c===null:(b[1]!==null&&same(c,b))};
const written=[],kept=[],skipped=[],skippedDel=[],trashed=[],saved=[];
const tag=()=>".slots-run-"+cr.randomBytes(6).toString("hex");
// Test seams: a shell command from SLOTS_RUN_TEST_AT_<point> runs at that point, SLOTS_RUN_TEST_NOLINK pretends hard links are unsupported, SLOTS_RUN_TEST_THROW=hash|unlink|delhash|write fails the last aside step, the hash of a file moved for deletion, or the write of a new file.
const hook=(n,env)=>{const c=process.env["SLOTS_RUN_TEST_AT_"+n];if(c)try{cp.execSync(c,{stdio:"ignore",env:{...process.env,...env}})}catch{}};
const left=(rel,aside,label)=>saved.push(rel+" (yours is "+(label||path.basename(aside))+")");
// Puts a moved-aside original back without ever replacing something that appeared at its place meanwhile; whatever cannot be put back stays beside it.
function restore(rel,abs,aside,label){
  try{
    const st=fs.lstatSync(aside);
    if(st.isSymbolicLink())fs.symlinkSync(fs.readlinkSync(aside),abs);
    else if(st.isDirectory()){
      // shortcut: node has no no-replace rename, so a directory created between this check and the rename would be replaced if it is empty
      try{fs.lstatSync(abs);throw new Error("destination exists")}catch(err){if(err.code!=="ENOENT")throw err}
      fs.renameSync(aside,abs);return;
    }
    else if(st.isFile()){
      try{fs.linkSync(aside,abs)}catch(err){
        if(err.code==="EEXIST")throw err;
        fs.copyFileSync(aside,abs,fs.constants.COPYFILE_EXCL);
        if(hashOf(aside)!==hashOf(abs))throw new Error("changed while copying");
      }
    }else throw new Error("not restorable");
    fs.unlinkSync(aside);
  }catch{left(rel,aside,label)}
}
// The destination is replaced last, and only after it was moved aside and found equal to the baseline, so a local edit made at any
// moment of a long write is kept. Every step that puts something at the destination refuses to replace: a file that appeared meanwhile is kept.
function install(rel,abs,e){
  const dir=path.dirname(abs),tmp=path.join(dir,tag()),aside=path.join(dir,tag()),b=base.get(rel);
  let moved=false,res="kept";
  try{
    if(e.kind==="f"){if(process.env.SLOTS_RUN_TEST_THROW==="write")throw new Error("injected");fs.writeFileSync(tmp,e.data,{flag:"wx"});fs.chmodSync(tmp,e.mode)}
    hook("tmp",{ASIDE:aside});
    try{fs.renameSync(abs,aside);moved=true}catch(err){if(err.code!=="ENOENT")throw err}
    const ok=moved?(b!==undefined&&b[1]!==null&&same(cur(aside),b)):b===undefined;
    hook("place",{ASIDE:aside});
    if(!ok){if(moved){moved=false;restore(rel,abs,aside)}return "kept"}
    try{
      if(e.kind==="l")fs.symlinkSync(e.link,abs);
      else{
        try{if(process.env.SLOTS_RUN_TEST_NOLINK)throw Object.assign(new Error("no hard links"),{code:"EPERM"});fs.linkSync(tmp,abs)}
        catch(err){if(err.code==="EEXIST")throw err;fs.copyFileSync(tmp,abs,fs.constants.COPYFILE_EXCL);fs.chmodSync(abs,e.mode)}
      }
      res="written";
    }catch(err){
      if(err.code!=="EEXIST")throw err;
      if(moved){moved=false;left(rel,aside)} // someone created the destination: keep theirs and the original
      return "kept";
    }
    hook("placed",{ASIDE:aside});
    if(moved){
      // The aside stays ours until it is gone; any failure reports it.
      try{
        if(process.env.SLOTS_RUN_TEST_THROW==="hash")throw new Error("injected");
        if(same(cur(aside),b)){
          if(process.env.SLOTS_RUN_TEST_THROW==="unlink")throw new Error("injected");
          // shortcut: a process that wrote through an old descriptor between this check and the unlink loses that write; detect and keep covers the rest
          fs.unlinkSync(aside);
        }else left(rel,aside);
      }catch{left(rel,aside)}
      moved=false;
    }
    return res;
  }catch{return "skipped"}
  finally{
    try{fs.unlinkSync(tmp)}catch{}
    if(moved)restore(rel,abs,aside);
  }
}
// The return budget is absolute: a wrapper that was stopped after its last check still writes nothing here once it ended.
const deadline=Number(process.env.SLOTS_RUN_APPLY_DEADLINE||0);
if(deadline>0){
  let t;try{t=process.env.SLOTS_RUN_TEST_CLOCK?Number(fs.readFileSync(process.env.SLOTS_RUN_TEST_CLOCK,"utf8")):Math.floor(Date.now()/1000)}catch{t=deadline}
  if(!(t<deadline)){
    console.error("slots-run: the return window ended before the files from "+machine+" could be applied; nothing was written here, and they stay in "+mirror+" there (kept 8 days)");
    if(process.env.SLOTS_RUN_APPLY_RESULT){try{fs.writeFileSync(process.env.SLOTS_RUN_APPLY_RESULT,"late")}catch{}}
    process.exit(0);
  }
}
for(const [rel,e] of entries){
  const abs=path.join(root,rel);
  try{
    const ps=parents(rel,false);
    if(ps==="link"){skipped.push(rel);continue}
    if(ps==="file"||!free(rel,abs)){kept.push(rel);continue}
    if(parents(rel,true)!=="ok"){skipped.push(rel);continue}
    if(!free(rel,abs)){kept.push(rel);continue}
    const r=install(rel,abs,e);
    (r==="written"?written:r==="skipped"?skipped:kept).push(rel);
  }catch{skipped.push(rel)}
}
for(const rel of deleted){
  const abs=path.join(root,rel);
  try{
    if(parents(rel,false)!=="ok"){skippedDel.push(rel);continue}
    const b=base.get(rel);
    if(!b||b[1]===null||!same(cur(abs),b)){kept.push(rel);continue}
    // The file is moved into its own fresh directory first and checked there, so an edit made after the check above is never trashed.
    const dir=path.join(path.dirname(abs),tag()),mv=path.join(dir,path.basename(abs)),label=path.basename(dir)+"/"+path.basename(abs);
    let owned=false; // true from the rename until the file is trashed or put back: any failure in between restores it or reports its path
    const giveBack=()=>{owned=false;hook("delplace",{FILE:abs});restore(rel,abs,mv,label)};
    try{
      fs.mkdirSync(dir);
      hook("delmove",{FILE:abs});
      try{fs.renameSync(abs,mv);owned=true}catch(err){if(err.code==="ENOENT"){kept.push(rel);continue}throw err}
      if(process.env.SLOTS_RUN_TEST_THROW==="delhash")throw new Error("injected");
      if(!same(cur(mv),b)){giveBack();kept.push(rel);continue}
      // shortcut: a write through a descriptor opened earlier that lands after this hash goes to the Trash with the file, where it is recoverable
      try{cp.execFileSync(process.env.SLOTS_RUN_TRASH||"/usr/bin/trash",[mv],{stdio:"ignore"});owned=false;trashed.push(rel)}
      catch{giveBack();skippedDel.push(rel)}
    }catch{if(owned)giveBack();skippedDel.push(rel)}
    finally{try{fs.rmdirSync(dir)}catch{}}
  }catch{skippedDel.push(rel)}
}
// What stayed local but already holds exactly what came back counts as returned: a file or link with the same kind, content and permission
// bits, or a deletion whose path is gone.
const identical=rel=>{try{
  if(parents(rel,false)!=="ok")return false;
  const abs=path.join(root,rel),e=entries.get(rel);
  if(!e)return cur(abs)===null;
  const st=fs.lstatSync(abs);
  if(e.kind==="l")return st.isSymbolicLink()&&fs.readlinkSync(abs)===e.link;
  return st.isFile()&&(st.mode&0o777)===e.mode&&fs.readFileSync(abs).equals(e.data);
}catch{return false}};
const stayed=kept.filter(rel=>!identical(rel));
const out=[];
if(written.length)out.push("brought back "+written.length+" file"+(written.length===1?"":"s")+" from "+machine);
if(stayed.length)out.push("kept your local version of: "+list(stayed));
// Outputs that could not be written here stay in the returned set on the other machine, which it keeps for 8 days.
if(skipped.length)out.push("not applied: "+list(skipped)+" (the new content stays on "+machine+" in "+mirror+" for 8 days)");
if(skippedDel.length)out.push("not applied: "+list(skippedDel)+" (deletion not done here)");
if(trashed.length)out.push("moved to Trash: "+list(trashed));
if(saved.length)out.push("your changed copy was left beside the original of: "+list(saved));
if(out.length)console.error("slots-run: "+out.join("; "));
// The machine-readable answer the wrapper needs before it lets the other machine drop the result files: everything was applied.
// Complete only when nothing of the announced entries and deletions is left undone here.
const whole=!stayed.length&&!skipped.length&&!skippedDel.length;
if(process.env.SLOTS_RUN_APPLY_NAMES&&!whole){
  const line=(label,a)=>a.map(n=>label+"="+JSON.stringify(n)+"\n").join("");
  try{fs.writeFileSync(process.env.SLOTS_RUN_APPLY_NAMES,line("kept",stayed)+line("skipped",skipped)+line("skipped-deletion",skippedDel))}catch{}
}
if(process.env.SLOTS_RUN_APPLY_RESULT){try{fs.writeFileSync(process.env.SLOTS_RUN_APPLY_RESULT,whole?"complete":"partial")}catch{}}
'
# An interrupted wrapper stops reading and applying and leaves everything on the other machine, in every placement.
return_interrupted() {
  if [ -n "$interrupted" ]; then
    echo "slots-run: files written on ${name:-$host} may not have come back; look in $recover and ~/.bb-slots/work/$key there (kept 8 days)" >&2
    return 0
  fi
  return 1
}
# One bounded read of a result file: at most 3 minutes and never past the return deadline; false when it failed or finished late.
ret_read() {
  rd_start=$(now)
  [ "$rd_start" -lt "$ret_deadline" ] || { ret_late=1; return 1; }
  # The read ends at the sooner of its own limit, counted from the sample above, and the return deadline: one absolute time, tested before the start.
  rd_end=$((rd_start + ret_read_limit)); [ "$rd_end" -le "$ret_deadline" ] || rd_end=$ret_deadline
  bounded "$rd_end" bb file read --host "$host" "$1" >"$2" 2>/dev/null || { [ "$(now)" -lt "$ret_deadline" ] || ret_late=1; return 1; }
  [ "$(now)" -lt "$ret_deadline" ] || { ret_late=1; return 1; }
}
# ret_cutoff <the end of the run, runner's clock>: moves the return deadline up when the age of the result, measured on the runner's clock (the time
# of the probe in $dir/home.now minus that stamp), leaves less than the window counted from the probe; never moves it later.
ret_cutoff() {
  rc_ended=$1; rc_probe=$(cat "$dir/home.now" 2>/dev/null)
  case ${rc_ended:-x} in *[!0-9]*) return ;; esac
  case ${rc_probe:-x} in *[!0-9]*) return ;; esac
  rc_age=$((rc_probe - rc_ended)); [ "$rc_age" -ge 0 ] || rc_age=0
  rc_alt=$((probe_local + ${SLOTS_RUN_TEST_RETURN_LIMIT:-1800} - rc_age))
  [ "$rc_alt" -ge "$ret_deadline" ] || ret_deadline=$rc_alt
}
# After a remote run: read the result files the runner left, check them, and apply them here. The runner's unreturned marker and the
# result folder are removed only when everything was applied (complete); any other end leaves them for the owner to recover from.
bring_back() {
  recover="~/.bb-slots/returns/$term"
  ret_deadline=$((${ret_start:-$(now)} + ${SLOTS_RUN_TEST_RETURN_LIMIT:-1800})) ret_read_limit=${SLOTS_RUN_TEST_READ_LIMIT:-180} ret_late= complete=
  # bb file paths must be absolute, so ask the machine for its home folder first.
  : >"$dir/home.now"; : >"$dir/home.ended"; : >"$dir/home.link"; probe_local=$(now)
  if ! rhome=$(remote_home); then
    rs_result=remote-home
    echo "slots-run: files written on ${name:-$host} may not have come back; look in $recover and ~/.bb-slots/work/$key there (kept 8 days)" >&2; input_after unknown; return
  fi
  if [ "$(cat "$dir/home.link" 2>/dev/null)" = linked ]; then
    rs_result=remote-home
    echo "slots-run: ~/.bb-slots on ${name:-$host} is or goes through a link, so nothing was read or removed there; the files written there may not have come back: look in $recover and ~/.bb-slots/work/$key (kept 8 days)" >&2; input_after unknown; return
  fi
  # The 30 minutes count from the end of the run as the runner stamped it, on the clock of that machine, which also told the time at this probe:
  # a wrapper that was stopped between the end of the run and its own stamp gets no new window. The cutoff is worked out here, before the first
  # file is read. A runner that stamps nothing leaves the wrapper's own stamp as the start.
  ret_cutoff "$(cat "$dir/home.ended" 2>/dev/null)"
  if [ "$(now)" -ge "$ret_deadline" ]; then
    [ "$(now)" -lt "$ret_deadline" ] || ret_late=1
    rs_result=deadline
    echo "slots-run: files written on ${name:-$host} may not have come back${ret_late:+ within 30 minutes}; look in $recover and ~/.bb-slots/work/$key there (kept 8 days)" >&2; input_after unknown; return
  fi
  ret=$rhome/.bb-slots/returns/$term/ret
  if ! ret_read "$ret.meta" "$dir/meta" || [ "$(sed -n 's/^nonce=//p' "$dir/meta")" != "$nonce" ]; then
    rs_result=meta-unreadable; [ -z "$ret_late" ] || rs_result=deadline
    echo "slots-run: files written on ${name:-$host} may not have come back${ret_late:+ within 30 minutes}; look in $recover and ~/.bb-slots/work/$key there (kept 8 days)" >&2; input_after unknown; return
  fi
  input_after "$(sed -n 's/^input=//p' "$dir/meta")"
  # The summary has the same stamp; it settles the cutoff when the probe could not read it.
  ret_cutoff "$(sed -n 's/^ended=//p' "$dir/meta")"
  if [ "$(now)" -ge "$ret_deadline" ]; then
    rs_result=deadline
    echo "slots-run: files written on ${name:-$host} may not have come back within 30 minutes; look in $recover and ~/.bb-slots/work/$key there (kept 8 days)" >&2; return
  fi
  if return_interrupted; then return; fi
  rstatus=$(sed -n 's/^status=//p' "$dir/meta"); rcount=$(sed -n 's/^count=//p' "$dir/meta")
  rbytes=$(sed -n 's/^bytes=//p' "$dir/meta"); rparts=$(sed -n 's/^parts=//p' "$dir/meta"); rdel=$(sed -n 's/^del=//p' "$dir/meta")
  rdelcount=$(sed -n 's/^delcount=//p' "$dir/meta"); rdelbytes=$(sed -n 's/^delbytes=//p' "$dir/meta")
  : >"$dir/del"
  keep=
  case $rstatus in
    none)
      # Nothing changed is a claim about the counts too: any announced entry, byte or deletion makes it unverifiable, and the copies stay.
      if [ "$rcount" = 0 ] && [ "$rbytes" = 0 ] && [ "$rdelcount" = 0 ] && [ "$rdelbytes" = 0 ]; then complete=1
      else rs_result=rejected; echo "slots-run: the result of ${name:-$host} says nothing changed but announces files; they stay in $recover there (kept 8 days)" >&2; fi ;;
    skipped) rs_result=over-limit; echo "slots-run: files written on ${name:-$host} were not brought back: $rbytes bytes is over SLOTS_RUN_RETURN_MAX; they stay in ~/.bb-slots/work/$key there, and the result folder is $recover (kept 8 days)" >&2 ;;
    packed)
      for rv in "$rcount" "$rbytes" "$rparts" "$rdelcount" "$rdelbytes" "$rdel"; do
        case ${rv:-x} in *[!0-9]*) keep=1 ;; esac
      done
      [ -z "$keep" ] || rs_result=meta-unreadable
      [ -z "$keep" ] || echo "slots-run: the file list from ${name:-$host} is unreadable; files stay in $recover there" >&2
      if [ -z "$keep" ] && [ ! -s "$dir/base.json" ]; then keep=1; rs_result=no-baseline; echo "slots-run: could not record this worktree before the run; files written on ${name:-$host} stay in $recover there" >&2; fi
      if [ -z "$keep" ]; then
        if [ "$rdel" = 1 ] && ! ret_read "$ret.del" "$dir/del"; then keep=1; rs_result=part-missing; fi
        set --; i=1
        while [ -z "$keep" ] && [ "$i" -le "$rparts" ]; do
          if return_interrupted; then return; fi
          ret_read "$ret.$i" "$dir/p$i" || { keep=1; rs_result=part-missing; break; }
          set -- "$@" "$dir/p$i"; i=$((i + 1))
        done
        if return_interrupted; then return; fi
        [ -n "$keep" ] || [ "$(now)" -lt "$ret_deadline" ] || { keep=1; ret_late=1; }
        [ -z "$ret_late" ] || rs_result=deadline
        if [ -n "$keep" ]; then echo "slots-run: could not read the files written on ${name:-$host}${ret_late:+ within 30 minutes}; they stay in $recover there (kept 8 days)" >&2
        else
          rm -f "$dir/apply-result"
          SLOTS_RUN_APPLY_DEADLINE=$ret_deadline SLOTS_RUN_APPLY_RESULT=$dir/apply-result SLOTS_RUN_APPLY_NAMES=$dir/apply-names node -e "$APPLY_JS" "$root" "$dir/base.json" "$dir/files" "$dir/del" "$rcount" "$rbytes" "$rdelcount" "$rdelbytes" "${name:-$host}" "$recover" "$@" || { keep=1; rs_result=rejected; echo "slots-run: files from ${name:-$host} stay in $recover there" >&2; }
          [ -n "$keep" ] || case $(cat "$dir/apply-result" 2>/dev/null) in complete) complete=1 ;; late) rs_result=deadline ;; *) rs_result=partial ;; esac
          # Whatever was not applied (a kept local version, a skipped file or deletion) is still in the result folder there.
          [ -n "$keep" ] || [ -n "$complete" ] || [ "$(cat "$dir/apply-result" 2>/dev/null)" = late ] || echo "slots-run: what was not applied from ${name:-$host} stays in $recover there (kept 8 days; the README, \"Cleanup on the other machine\", says how to unpack it)" >&2
        fi
      fi ;;
    *) rs_result=pack-failed; echo "slots-run: files written on ${name:-$host} were not brought back (packing failed); they stay in ~/.bb-slots/work/$key there, and the result folder is $recover (kept 8 days)" >&2 ;;
  esac
  [ -n "$complete" ] || return
  # The files are applied; an interrupted wrapper leaves the copies on the other machine, which expire there after 8 days. The marker goes
  # first, so a cut-short cleanup never leaves a warning for files that are already here.
  if [ -n "$interrupted" ]; then echo "slots-run: the files from ${name:-$host} are applied here, but the copies in $recover on that machine were not removed (kept 8 days)" >&2; return; fi
  # The result folder goes only after the marker that points at it is confirmed gone; otherwise the marker would outlive what it names and the next
  # run of this worktree would take it for files that exist only in the mirror.
  if ! bounded_for 60 bb file remove --yes --host "$host" "$rhome/.bb-slots/work/$key.unreturned.$nonce" >/dev/null 2>&1; then
    rs_result=marker-left
    echo "slots-run: the files from ${name:-$host} are applied here, but the unreturned marker on that machine could not be removed; the copies stay in $recover (kept 8 days) and the marker ~/.bb-slots/work/$key.unreturned.$nonce there goes with them" >&2; return
  fi
  rs_result=folder-left
  if [ -n "$interrupted" ]; then echo "slots-run: the files from ${name:-$host} are applied here, but the copies in $recover on that machine were not removed (kept 8 days)" >&2; return; fi
  if bounded_for 60 bb file remove --yes --recursive --host "$host" "$rhome/.bb-slots/returns/$term" >/dev/null 2>&1; then rs_result=complete
  else echo "slots-run: the files from ${name:-$host} are applied here; the copies in $recover on that machine could not be removed and expire there after 8 days" >&2; fi
}
# Copy the Git worktree to the leased machine and run the command there.
git_snapshot() (
  cd "$root" || exit 1
  export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
  format=$(git rev-parse --show-object-format) && index=$(git rev-parse --git-path index) || exit 1
  snapshot=$dir/.git
  head=$(git rev-parse --verify HEAD) || exit 1
  main=$(git rev-parse --verify --quiet refs/remotes/origin/main) || main=
  if [ -n "$main" ] && [ "$(git cat-file -t "$main")" != commit ]; then
    echo "slots-run: origin/main does not identify a commit" >&2
    exit 1
  fi
  set -- "$head"
  [ -z "$main" ] || set -- "$@" "$main"
  printf '%s\n' "$@" >"$dir/revisions"
  git -c init.defaultRefFormat=files init -q --bare --template= --object-format="$format" "$snapshot" &&
    git --git-dir="$snapshot" config core.bare false &&
    git rev-list --parents -n 1 "$head" >"$snapshot/slots-head" &&
    read -r head parents <"$snapshot/slots-head" &&
    printf '%s\n' "$head" >"$snapshot/HEAD" &&
    printf '%s\n' "$main" >"$snapshot/slots-main" &&
    source_status >"$dir/status1" &&
    cp "$index" "$snapshot/index" &&
    GIT_INDEX_FILE="$snapshot/index" git -c core.fsmonitor=false update-index --no-fsmonitor --no-untracked-cache --no-split-index || exit 1

  # A file this session cannot read ($dir/hidden) is not copied, and the other machine must show what git status shows here: a tracked one is
  # marked skip-worktree, so that it is not reported deleted there, and the line of an untracked one (or of a folder of only such files) goes.
  if [ -s "$dir/hidden" ]; then
    # Only stage 0: an unmerged path cannot be marked, and git status shows its conflict there as here.
    GIT_INDEX_FILE="$snapshot/index" git ls-files --stage -z >"$dir/index-entries" &&
      perl -0ne '
        BEGIN { local $/ = "\n"; open my $h, "<", shift or die "$!\n"; chomp(my @l = <$h>); %hidden = map { ($_, 1) } @l }
        chomp; print "$1\0" if /\A\d+ [0-9a-f]+ 0\t(.*)\z/s && $hidden{$1};
      ' "$dir/hidden" "$dir/index-entries" >"$dir/hidden-tracked" &&
      GIT_INDEX_FILE="$snapshot/index" git update-index -z --skip-worktree --stdin <"$dir/hidden-tracked" || exit 1
  fi

  # Preserve only shallow boundaries reachable from the exported tips, if any.
  shallow=$(git rev-parse --git-path shallow) || exit 1
  : >"$snapshot/slots-shallow"
  if [ -s "$shallow" ]; then
    git rev-list "$@" >"$dir/reachable" || exit 1
    awk 'FILENAME == ARGV[1] { reachable[$0] = 1; next } $0 in reachable' "$dir/reachable" "$shallow" >"$snapshot/slots-shallow" || exit 1
    if [ -s "$snapshot/slots-shallow" ]; then
      cp "$snapshot/slots-shallow" "$snapshot/shallow" || exit 1
      echo "slots-run: source Git checkout is shallow; snapshot preserves its available history" >&2
    fi
  fi

  : >"$dir/tree-objects"
  for commit in "$head" $parents; do
    git ls-tree -rt --format="%(objectmode) %(objectname)" "$commit" >>"$dir/tree-objects" || exit 1
  done
  GIT_INDEX_FILE="$snapshot/index" git ls-files --stage --sparse >"$dir/index-objects" || exit 1
  if ! awk '$1 == "160000" || ($1 == "040000" && NF > 2) { exit 1 } FILENAME == ARGV[2] { print $2 }' \
    "$dir/tree-objects" "$dir/index-objects" >>"$dir/revisions"; then
    echo "slots-run: Git snapshots require a full index and a checkout without submodules" >&2
    exit 1
  fi
  # The Git objects of a hidden file stay here too: every version in the history of the tips and in the index, under its path and the names it
  # had before an exact rename, also when a readable file has the same content (that file is still copied from disk). Paths and object IDs are
  # enough; no content is read.
  : >"$dir/excluded"
  if [ -s "$dir/hidden" ]; then
    git log --no-show-signature --format= --raw -z --no-abbrev -M100% --root --diff-merges=separate "$@" -- >"$dir/history" &&
      GIT_INDEX_FILE="$snapshot/index" git diff-index --cached --raw -z --no-abbrev -M100% "$head" -- >>"$dir/history" &&
      perl -e '
        open my $h, "<", $ARGV[0] or die "$ARGV[0]: $!\n";
        chomp(my @hidden = <$h>);
        my (%at, %before);
        local $/ = "\0";
        open my $l, "<", $ARGV[1] or die "$ARGV[1]: $!\n";
        while (defined(my $change = <$l>)) {
          next unless $change =~ /\A\n*:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*\0\z/;
          my ($from, $to, $kind) = ($1, $2, $3);
          chomp(my $old = <$l>);
          my $new = $old;
          if ($kind eq "R") { chomp($new = <$l>); $before{$new}{$old} = 1 }
          $at{$old}{$from} = $at{$new}{$to} = 1;
        }
        open my $i, "<", $ARGV[2] or die "$ARGV[2]: $!\n";
        while (defined(my $entry = <$i>)) {
          chomp $entry;
          my ($id, $path) = $entry =~ /\A\d+ ([0-9a-f]+) \d\t(.*)\z/s or die "unexpected index entry\n";
          $at{$path}{$id} = 1;
        }
        my %seen = map { ($_, 1) } @hidden;
        for (my $n = 0; $n < @hidden; $n++) { push @hidden, grep { !$seen{$_}++ } keys %{$before{$hidden[$n]} || {}} }
        my %gone = map { %{$at{$_} || {}} } @hidden;
        print "$_\n" for sort grep { !/\A0+\z/ } keys %gone;
      ' "$dir/hidden" "$dir/history" "$dir/index-entries" >"$dir/excluded" || exit 1
  fi
  if [ -s "$dir/excluded" ]; then
    cp "$dir/excluded" "$snapshot/slots-excluded" &&
      git rev-list --objects --missing=error --stdin <"$dir/revisions" >"$dir/objects" &&
      awk 'FILENAME == ARGV[1] { excluded[$0] = 1; next } !($1 in excluded)' "$dir/excluded" "$dir/objects" >"$dir/packed" &&
      git pack-objects "$snapshot/objects/pack/pack" <"$dir/packed" >/dev/null
  else
    git pack-objects --revs --missing=error "$snapshot/objects/pack/pack" <"$dir/revisions" >/dev/null
  fi || {
    echo "slots-run: could not pack Git history and index objects" >&2
    exit 1
  }
  if [ -n "$main" ]; then
    git -c core.logAllRefUpdates=false --git-dir="$snapshot" update-ref refs/remotes/origin/main "$main" || exit 1
  fi

  for option in core.fileMode core.symlinks core.ignoreCase core.precomposeUnicode core.autocrlf core.eol status.renames status.showUntrackedFiles; do
    if value=$(git config --get "$option"); then git --git-dir="$snapshot" config "$option" "$value" || exit 1; fi
  done
  # As source_status lists here: the other machine does not have the objects left out.
  if [ -s "$dir/hidden" ]; then git --git-dir="$snapshot" config status.renames false || exit 1; fi
  perl -e '
    my @lists;
    for (@ARGV[0, 1]) { open my $f, "<", $_ or die "$_: $!\n"; chomp(my @l = <$f>); push @lists, \@l }
    my ($hidden, $copied) = @lists;
    my %hidden = map { ($_, 1) } @$hidden;
    open my $s, "<", $ARGV[2] or die "$ARGV[2]: $!\n";
    local $/ = "\0";
    while (defined(my $r = <$s>)) {
      if ($r =~ /\A\?\? (.*?)\0\z/s) {
        my $p = $1;
        next if $hidden{$p} || ($p =~ m{/\z} && grep({ index($_, $p) == 0 } @$hidden) && !grep({ index($_, $p) == 0 } @$copied));
      }
      print $r;
      print scalar <$s> if $r =~ /\A(?:[RC]|.[RC])/;
    }
  ' "$dir/hidden" "$dir/files" "$dir/status1" >"$snapshot/slots-status" || exit 1

  global_ignore=$(git config --path --get core.excludesFile) || global_ignore=${XDG_CONFIG_HOME:-$HOME/.config}/git/ignore
  repo_ignore=$(git rev-parse --git-path info/exclude) || exit 1
  mkdir -p "$snapshot/info" && git --git-dir="$snapshot" config core.excludesFile /dev/null || exit 1
  for ignore in "$global_ignore" "$repo_ignore"; do
    if [ -f "$ignore" ]; then cat "$ignore" && printf '\n' || exit 1; fi
  done >"$snapshot/info/exclude"
)

# git status of the source. With a file this session cannot read ($dir/hidden), renames are not looked for: finding one reads the contents.
source_status() (
  cd "$root" || exit 1
  [ ! -s "$dir/hidden" ] || set -- -c status.renames=false
  GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 git "$@" --no-optional-locks status --porcelain -z
)

# history_paths: every path added anywhere in the history the snapshot carries, so that one removed since is asked about too. Names only.
history_paths() (
  cd "$root" || exit 1
  export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1
  set -- HEAD
  ! git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null || set -- "$@" refs/remotes/origin/main
  git log --no-show-signature --format= --name-only -z --no-renames --diff-filter=A --root --diff-merges=combined "$@" --
)

# unreadable_paths <NUL list>...: the listed paths, one per line, that this session cannot even look at: a read rule of an agent sandbox answers
# EPERM (a folder without search permission EACCES). git status passes over such a tracked file in silence, and no copy of the folder can hold it.
unreadable_paths() (
  cd "$root" || exit 1
  p=/usr/bin/perl; [ -x "$p" ] || p=perl
  "$p" -0ne '
    chomp;
    next if $seen{$_}++ || lstat($_) || !($!{EPERM} || $!{EACCES});
    die "slots-run: paths with newlines are unsupported\n" if /\n/;
    print "$_\n";
  ' "$@"
)

git_worktree_list() (
  cd "$root" || exit 1
  git ls-files -z -co --deduplicate --exclude-standard >"$dir/paths" || exit 1
  # Match the line-based mirror manifest, but pass literal paths to tar below.
  perl -0ne '
    chomp;
    die "slots-run: paths with newlines are unsupported\n" if /\n/;
    die "slots-run: nested Git worktrees and submodules are unsupported\n" if /\/$/;
    my @parts = split m{/};
    pop @parts;
    my $parent = ".";
    for my $p (@parts) { $parent .= "/$p"; next LINE if -l $parent || !-d _ }
    print "$_\n" if -l || -f _;
  ' "$dir/paths" >"$dir/files"
)

# upload_write <path on the machine>: stdin to that file, within what is left of the 2-hour budget for the whole transfer. The deadline is
# checked before and after the write; a write that ends late counts as failed, so no part of an expired attempt is ever the last one written.
upload_write() {
  # The deadline is absolute and tested before the write is dispatched (in bounded), so a wrapper stopped past it sends nothing.
  bounded "$up_deadline" bb file write --create-parents --host "$host" --stdin "$1" >/dev/null 2>"$dir/err" || {
    [ "$(now)" -lt "$up_deadline" ] || echo "the transfer took longer than $((up_limit / 60)) minutes" >"$dir/err"
    return 1
  }
  [ "$(now)" -lt "$up_deadline" ] || { echo "the transfer took longer than $((up_limit / 60)) minutes" >"$dir/err"; return 1; }
}
# Base64 expands each 15 MB part to about 20 MB, below the file API limit.
upload_scratch_remove() { rm -f "$dir/upload.tar" "$dir/upload.gz" "$dir"/upload.part.* "$dir/encoded"; }
upload_archive() {
  upload_error= upload_diag=
  if ! gzip -c "$1" >"$dir/upload.gz" 2>>"$dir/err"; then
    upload_error=archive-failed; upload_diag='could not compress the archive'
    echo "$upload_diag" >>"$dir/err"
    setup_step=archive
    upload_scratch_remove
    return 1
  fi
  if ! LC_ALL=C split -b "${SLOTS_RUN_TEST_UPLOAD_PART_BYTES:-15000000}" "$dir/upload.gz" "$dir/upload.part." 2>>"$dir/err"; then
    upload_error=archive-failed; upload_diag='could not split the compressed archive'
    echo "$upload_diag" >>"$dir/err"
    setup_step=archive
    upload_scratch_remove
    return 1
  fi
  rm -f "$dir/upload.tar" "$dir/upload.gz"
  for piece in "$dir"/upload.part.*; do
    upload_parts=$((upload_parts + 1))
    if [ -n "$interrupted" ]; then upload_scratch_remove; remove_git_upload; return 1; fi
    if ! base64 <"$piece" >"$dir/encoded" 2>"$dir/err"; then upload_error=archive-failed; upload_diag='could not encode the archive'; echo "$upload_diag" >>"$dir/err"; setup_step=archive; upload_scratch_remove; remove_git_upload; return 1; fi
    if [ -n "$interrupted" ]; then upload_scratch_remove; remove_git_upload; return 1; fi
    if ! upload_write "$upload.part.$upload_parts" <"$dir/encoded"; then setup_step=upload; upload_scratch_remove; remove_git_upload; return 1; fi
    rm -f "$piece"
  done
  rm -f "$dir/encoded"
  if [ -n "$interrupted" ]; then upload_scratch_remove; remove_git_upload; return 1; fi
}

remove_input_upload() {
  [ -z "$input_file" ] || remove_git_upload
}
# What the command did to a carried input copy: say so once and record it. The copy itself is removed by Slots when the use ends.
input_after() {
  [ -n "$input_carry" ] || return 0
  input_carry=
  case $1 in
    same) ;;
    changed)
      echo "slots-run: Input changed on ${name:-$host}; changes discarded. Write results to the worktree" >&2
      bb slots input --use "$use" --event modified-discarded >/dev/null 2>&1 || : ;;
    *)
      echo "slots-run: could not confirm whether the command changed the input copy on ${name:-$host}; any changes to it are not returned, and whether it changed is unknown. Write results to the worktree" >&2
      bb slots input --use "$use" --event check-unknown >/dev/null 2>&1 || : ;;
  esac
  return 0
}
# The whole transfer folder of this attempt, parts, control file and input archive.
remove_git_upload() {
  bounded_for 60 bb file remove --yes --recursive --host "$host" "$updir" >/dev/null 2>&1
}

# Colima identity of the Docker engine on the remote host: `colima-vm <profile> <machine-id>`, or `clock-skip <cause>`.
CLOCK_IDENT='if [ -n "${DOCKER_CONTEXT:-}" ]; then e=$(docker --context "$DOCKER_CONTEXT" context inspect --format "{{.Endpoints.docker.Host}}" 2>/dev/null); else e=$(docker context inspect --format "{{.Endpoints.docker.Host}}" 2>/dev/null); fi || { echo "clock-skip Docker context unavailable"; exit 0; }
d=${COLIMA_HOME:-$HOME/.colima}
case $e in "unix://$d/"*/docker.sock) p=${e#"unix://$d/"}; p=${p%/docker.sock} ;; *) echo "clock-skip Docker is not Colima"; exit 0 ;; esac
case $p in ""|*/*|*[!A-Za-z0-9._-]*) echo "clock-skip Docker is not Colima"; exit 0 ;; esac
command -v colima >/dev/null 2>&1 || { echo "clock-skip colima unavailable"; exit 0; }
m=$(colima ssh --profile "$p" -- cat /etc/machine-id 2>/dev/null | tr -d "\r\n")
case $m in ""|*[!0-9a-f]*) echo "clock-skip VM identity unavailable"; exit 0 ;; esac
[ ${#m} -eq 32 ] || { echo "clock-skip VM identity unavailable"; exit 0; }
echo "colima-vm $p $m"'
# Run as root inside the VM. The step changes the clock only under the VM lock while its token is not closed; closing takes the same
# lock and reports success only once the marker is on disk, so no step of a closed token can land later. Markers are never removed.
CLOCK_VM_STEP='[ "$(cat /etc/machine-id)" = __MID__ ] || exit 79; command -v flock >/dev/null || exit 76; mkdir -p /var/lib/bb-slots || exit 78; ( : >>/var/lib/bb-slots/clock.lock ) 2>/dev/null || exit 78; exec 9>>/var/lib/bb-slots/clock.lock; flock -w 20 9 || exit 77; [ ! -e /var/lib/bb-slots/closed.__TOKEN__ ] || exit 75; n=$(date +%s%N) || exit 78; t=$((n - __OFFSET__)); date -u -s "@$((t / 1000000000)).$(printf %09d $((t % 1000000000)))" >/dev/null'
CLOCK_VM_CLOSE='[ "$(cat /etc/machine-id)" = __MID__ ] || exit 79; command -v flock >/dev/null || exit 76; mkdir -p /var/lib/bb-slots || exit 78; ( : >>/var/lib/bb-slots/clock.lock ) 2>/dev/null || exit 78; exec 9>>/var/lib/bb-slots/clock.lock; flock -w 20 9 || exit 77; ( : >/var/lib/bb-slots/closed.__TOKEN__ ) 2>/dev/null || exit 78; [ -f /var/lib/bb-slots/closed.__TOKEN__ ] || exit 78; sync /var/lib/bb-slots/closed.__TOKEN__ /var/lib/bb-slots /var/lib || exit 78; echo closed __TOKEN__'
# A Slots clock RPC as one line: held <token> <canStep>, wait, confirm <token> <profile> <machine-id>, stepping, refused <reason>, ok, or error.
clock_rpc() {
  "$@" --json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", x => s += x).on("end", () => {
      try {
        const r = JSON.parse(s); if (r.ok !== true) throw 0;
        const d = r.data, ok = (v, re) => typeof v === "string" && re.test(v);
        if (d === null) return console.log("ok");
        if (d.kind === "held" && ok(d.token, /^[a-z0-9]{24}$/) && typeof d.canStep === "boolean") return console.log("held " + d.token + " " + d.canStep);
        if (d.kind === "confirm" && ok(d.token, /^[a-z0-9]{24}$/)) return console.log(["confirm", d.token, ...(ok(d.profile, /^[A-Za-z0-9._-]{1,64}$/) && ok(d.machineId, /^[0-9a-f]{32}$/) ? [d.profile, d.machineId] : [])].join(" "));
        if (d.kind === "wait" || d.kind === "stepping") return console.log(d.kind);
        if (d.kind === "refused") return console.log("refused " + String(d.reason).replace(/[^A-Za-z0-9 .,:-]/g, "").slice(0, 100));
        throw 0;
      } catch { console.log("error"); }
    });'
}
# Runs a short command on $host; prints "exit <code>" and then its output, or "unknown" when bb reports no exit code.
clock_remote() {
  cterm=$(random_token 23456789abcdefghijkmnpqrstuvwxyz 10) || { echo unknown; return 0; }
  cterm=term_$cterm
  bb terminal run --machine "$host" --id "$cterm" --timeout 60s --max-output-bytes 4096 --json -- "$@" >"$dir/clock-remote" 2>/dev/null
  bb terminal close "$cterm" >/dev/null 2>&1
  node -e 'try { const t = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    if (t.observation === "exited" && Number.isInteger(t.exitCode)) { console.log("exit " + t.exitCode); process.stdout.write(String(t.output ?? "").replace(/\r/g, "")); } else console.log("unknown");
  } catch { console.log("unknown"); }' "$dir/clock-remote"
}
# The VM script for this token, machine id and step (ns), as root in the Colima profile.
clock_vm() { clock_remote sh -c 'exec colima ssh --profile "$1" -- sudo -n sh -c "$2"' sh "$2" "$(printf %s "$1" | sed "s/__TOKEN__/$3/g; s/__MID__/$4/g; s/__OFFSET__/${5:-0}/g")"; }
# Closes a clock token in that VM: true only on exit 0 with `closed <token>` as the last line.
clock_close() {
  out=$(clock_vm "$CLOCK_VM_CLOSE" "$2" "$1" "$3")
  [ "$(printf '%s\n' "$out" | head -n 1)" = "exit 0" ] && [ "$(printf '%s\n' "$out" | sed '/^$/d' | tail -n 1)" = "closed $1" ]
}
# clock_end <result> <step state> [detail]: records the check with the measured ranges; three tries.
clock_end() {
  r=$1 s=$2 d=${3:-}
  set -- bb slots clock end --use "$use" --result "$r" --step-state "$s"
  [ -z "$d" ] || set -- "$@" --detail "$d"
  [ -z "$clock_before" ] || set -- "$@" "--before=$clock_before"
  [ -z "$clock_after" ] || set -- "$@" "--after=$clock_after"
  [ -z "$clock_offset" ] || set -- "$@" "--offset=$clock_offset"
  tries=0
  while [ "$tries" -lt 3 ]; do [ "$(clock_rpc "$@")" = ok ] && return 0; tries=$((tries + 1)); done
  echo "slots-run: could not record the Docker clock check" >&2
  clock_reason="unknown: could not record the clock check"
  return 1
}
# Sets clock_low and clock_high (µs) when the last probe measured a range.
clock_measured() {
  r=$(node -e 'try { const t = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const m = String(t.output ?? "").split(/\r?\n/).filter(l => /^clock-range /.test(l)), x = m.length === 1 && /^clock-range (-?\d+) (-?\d+)$/.exec(m[0]);
    if (x && Number.isSafeInteger(+x[1]) && Number.isSafeInteger(+x[2]) && +x[1] <= +x[2]) console.log(x[1] + " " + x[2]);
  } catch {}' "$dir/clock-result" 2>/dev/null)
  [ -n "$r" ] || return 1
  clock_low=${r% *} clock_high=${r#* }
}
probe_clock() { rm -f "$dir/clock-result"; check_docker_clock; }
# Holds the machine's clock check, probes, and steps the Colima VM clock once when the range is out. 0: the run may go remote.
clock_gate() {
  clock_before= clock_after= clock_offset= waited=0
  while :; do
    reply=$(clock_rpc bb slots clock begin --use "$use")
    case $reply in
      "held "*) set -- $reply; token=$2; break ;;
      wait)
        if [ "$waited" -ge 120 ] || [ -n "$interrupted" ]; then clock_reason="unknown: another Docker clock check holds this machine"; clock_end skipped none "hold busy"; return 1; fi
        sleep "$interval"; waited=$((waited + 1)) ;;
      "confirm "*)
        set -- $reply
        if [ "$#" -eq 4 ] && clock_close "$2" "$3" "$4" && [ "$(clock_rpc bb slots clock confirm --use "$use" --token "$2")" = ok ]; then
          echo "slots-run: closed an unconfirmed Docker clock step on $host" >&2
        else
          clock_reason="unknown: an earlier Docker clock step on this machine is unconfirmed"; clock_end failed none "could not close token $2"; return 1
        fi ;;
      *) clock_reason="unknown: could not hold the Docker clock check"; return 1 ;;
    esac
  done
  if probe_clock; then clock_measured && clock_before="$clock_low,$clock_high"; clock_end in-range none; return; fi
  [ -z "$interrupted" ] || return 1
  if ! clock_measured; then clock_end skipped none "first probe $clock_reason"; return 1; fi
  clock_before="$clock_low,$clock_high"
  resync=$(bb slots config get dockerClockResync --json 2>/dev/null | node -e 'let s = ""; process.stdin.on("data", x => s += x).on("end", () => { try { const r = JSON.parse(s); if (r.ok === true && r.data?.key === "dockerClockResync" && ["on", "off"].includes(r.data.value)) console.log(r.data.value); } catch {} });')
  case $resync in
    on) ;;
    off) clock_end skipped none "resync off"; return 1 ;;
    *) clock_end skipped none "setting unavailable"; return 1 ;;
  esac
  ident=$(clock_remote sh -c "$CLOCK_IDENT" | grep -E '^(colima-vm|clock-skip) ' | tail -n 1)
  case $ident in
    "colima-vm "*) set -- $ident; profile=$2 mid=$3 ;;
    "clock-skip "*) echo "slots-run: Docker clock resync skipped: ${ident#clock-skip }" >&2; clock_end skipped none "${ident#clock-skip }"; return 1 ;;
    *) clock_end skipped none "VM identity unavailable"; return 1 ;;
  esac
  case $profile$mid in *[!A-Za-z0-9._-]*) clock_end skipped none "VM identity unavailable"; return 1 ;; esac
  [ -z "$interrupted" ] || return 1
  reply=$(clock_rpc bb slots clock step --use "$use" --profile "$profile" --machine-id "$mid")
  if [ "$reply" != stepping ]; then echo "slots-run: Docker clock resync skipped: ${reply#refused }" >&2; clock_end skipped none "step ${reply}"; return 1; fi
  clock_offset=$(( (clock_low + clock_high) / 2 ))
  out=$(clock_vm "$CLOCK_VM_STEP" "$profile" "$token" "$mid" "$((clock_offset * 1000))")
  case $(printf '%s\n' "$out" | head -n 1) in
    "exit 0") ;;
    "exit 75") clock_end skipped finished "token closed"; return 1 ;;
    "exit 76") clock_end failed finished "flock unavailable"; return 1 ;;
    "exit 77") clock_end failed finished "lock busy"; return 1 ;;
    "exit 78") clock_end failed finished "VM write failed"; return 1 ;;
    "exit 79") clock_end failed finished "VM identity changed"; return 1 ;;
    "exit "*) clock_end failed finished "step failed with $(printf '%s\n' "$out" | head -n 1)"; return 1 ;;
    *)
      # The step may still land: only a closed token frees the machine.
      if clock_close "$token" "$profile" "$mid" || clock_close "$token" "$profile" "$mid"; then clock_end failed fenced "step outcome unknown; token closed"
      else clock_end failed unknown "step outcome unknown"; fi
      return 1 ;;
  esac
  echo "slots-run: stepped the Docker clock on $host by $((-clock_offset)) µs" >&2
  if probe_clock; then clock_measured && clock_after="$clock_low,$clock_high"; clock_end synced finished; return; fi
  if clock_measured; then clock_after="$clock_low,$clock_high"; clock_end still-skewed finished; else clock_end failed finished "re-probe $clock_reason"; fi
  return 1
}

check_docker_clock() {
  if ! bb slots config get dockerClockSkewLimitMs --json >"$dir/clock-config" 2>/dev/null ||
     ! clock_limit=$(node -e '
       const result = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
       const value = result.data?.value;
       if (result.ok !== true || result.data?.key !== "dockerClockSkewLimitMs" || !Number.isSafeInteger(value) || value < 1) process.exit(1);
       process.stdout.write(String(value));
     ' "$dir/clock-config" 2>/dev/null); then
    clock_reason="unknown: could not read the skew limit"
    return 1
  fi
  [ -z "$interrupted" ] || return 1
  if ! clock_term=$(random_token 23456789abcdefghijkmnpqrstuvwxyz 10); then clock_reason="unknown: could not make a terminal id"; return 1; fi
  clock_term=term_$clock_term
  clock_probe=$(cat <<'CLOCK_PROBE'
use strict;
use warnings;
use File::Temp qw(tempdir);
use IPC::Open2 qw(open2);
use POSIX qw(_exit);
use Time::HiRes qw(gettimeofday clock_gettime CLOCK_MONOTONIC);

sub wall_us {
    my ($sec, $usec) = gettimeofday();
    return $sec * 1_000_000 + $usec;
}

# Match Docker CLI precedence: an explicit context overrides DOCKER_HOST.
my @docker = ("docker");
push @docker, "--context", $ENV{DOCKER_CONTEXT} if length($ENV{DOCKER_CONTEXT} // "");
my $scratch = tempdir(CLEANUP => 1);
my $cidfile = "$scratch/probe.cid";
my ($from, $to, $pid, $context);
my ($common_low, $common_high);
local $SIG{PIPE} = "IGNORE";
local $SIG{ALRM} = sub { die "probe timed out\n" };
local $SIG{INT} = local $SIG{TERM} = local $SIG{HUP} = sub { die "probe interrupted\n" };

my $ok = eval {
    alarm 20;
    open($context, "-|", @docker, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}") or die "Docker CLI unavailable\n";
    my $endpoint = <$context> // "";
    my $context_ok = close $context;
    die "Docker context unavailable\n" unless $context_ok;
    chomp $endpoint;
    die "Docker endpoint is not a local Unix socket\n" unless $endpoint =~ m{\Aunix://(/.+)\z} && -S $1;
    open my $image, "-|", @docker, "image", "inspect", "--format={{.Id}}", "debian:bookworm-slim" or die "Docker CLI unavailable\n";
    my $image_id = <$image> // "";
    my $image_ok = close $image;
    die "probe image unavailable\n" unless $image_ok && $image_id =~ /\Asha256:[0-9a-f]{64}\n\z/;
    $pid = open2($from, $to, @docker, "run", "--rm", "-i", "--pull=never", "--cidfile", $cidfile,
        "--network=none", "--read-only", "--cap-drop=ALL", "debian:bookworm-slim", "timeout", "25s", "sh", "-c",
        'printf "ready\n"; while IFS= read -r request; do date +%s%N || exit; done');
    $to->autoflush(1);
    die "probe container did not start\n" unless (<$from> // "") eq "ready\n";
    my $mono_start = clock_gettime(CLOCK_MONOTONIC);
    my $wall_start = wall_us();
    for (1..5) {
        my $before = wall_us();
        print {$to} "time\n" or die "probe container input closed\n";
        my $line = <$from>;
        my $after = wall_us();
        my $elapsed = (clock_gettime(CLOCK_MONOTONIC) - $mono_start) * 1_000_000;
        die "invalid container clock sample\n" unless defined($line) && $line =~ /\A([0-9]{16})[0-9]{3}\n\z/;
        my $vm = 0 + $1;
        die "host clock stepped\n" if $after < $before || abs($after - $wall_start - $elapsed) > 1_000;
        # Widen by 1 μs on each side for truncation of both wall timestamps.
        my ($low, $high) = ($vm - $after - 1, $vm - $before + 1);
        $common_low = $low if !defined($common_low) || $low > $common_low;
        $common_high = $high if !defined($common_high) || $high < $common_high;
        die "clock samples disagree\n" if $common_low > $common_high;
    }
    close $to;
    waitpid($pid, 0);
    my $status = $?;
    undef $pid;
    die "probe container failed\n" if $status;
    1;
};
my $failure = $@;
alarm 0;
if (!$ok) {
    close $to if defined $to && defined fileno($to);
    if ($pid) {
        kill "KILL", $pid;
        waitpid($pid, 0);
    }
    # If Docker created the container, remove only the ID from this run.
    if (open my $id_file, "<", $cidfile) {
        my $id = <$id_file> // "";
        chomp $id;
        if ($id =~ /\A[0-9a-f]{64}\z/) {
            my $cleaner = fork();
            if (defined($cleaner) && !$cleaner) {
                open STDOUT, ">", "/dev/null";
                exec(@docker, "rm", "-f", $id) or _exit(1);
            }
            if ($cleaner) {
                eval { alarm 4; waitpid($cleaner, 0); };
                alarm 0;
                if ($@) { kill "KILL", $cleaner; waitpid($cleaner, 0); }
            }
        }
    }
    # Use a bounded protocol line. Other Docker diagnostics are not forwarded.
    $failure = "probe failed" unless $failure =~ /\A[A-Za-z0-9 .:-]{1,100}\n\z/;
    chomp $failure;
    print "clock-unknown $failure\n";
    exit 0;
}
print "clock-range $common_low $common_high\n";
CLOCK_PROBE
)
  bb terminal run --machine "$host" --id "$clock_term" --timeout 30s --max-output-bytes 4096 --json -- \
    sh -c 'if command -v perl >/dev/null; then exec perl -e "$1"; fi; echo "clock-unknown Perl unavailable"' sh "$clock_probe" >"$dir/clock-result" 2>/dev/null
  clock_terminal_status=$?
  bb terminal close "$clock_term" >/dev/null 2>&1
  if [ "$clock_terminal_status" -ne 0 ] || [ -n "$interrupted" ]; then
    clock_reason="unknown: remote probe did not complete"
    return 1
  fi
  if clock_reason=$(node -e '
    const unknown = cause => { console.log("unknown: " + cause); process.exit(1); };
    let terminal;
    try { terminal = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); }
    catch { unknown("invalid probe result"); }
    if (terminal.observation !== "exited" || terminal.exitCode !== 0 || typeof terminal.output !== "string")
      unknown("remote probe did not complete");
    const lines = terminal.output.split(/\r?\n/).filter(line => /^clock-(range|unknown) /.test(line));
    if (lines.length !== 1) unknown("missing or ambiguous clock sample");
    const cause = /^clock-unknown ([A-Za-z0-9 .:-]{1,100})$/.exec(lines[0]);
    if (cause) unknown(cause[1]);
    const match = /^clock-range (-?\d+) (-?\d+)$/.exec(lines[0]);
    if (!match) unknown("invalid clock range");
    const low = Number(match[1]), high = Number(match[2]), limit = Number(process.argv[2]);
    if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low > high) unknown("invalid clock range");
    // A database in the VM compares its now() with host timestamps in both directions: the whole range must fit within ±limit.
    if (low / 1000 >= -limit && high / 1000 <= limit) process.exit(0);
    const signedMs = us => (us >= 0 ? "+" : "") + (us / 1000).toFixed(3);
    const detail = signedMs(low) + ".." + signedMs(high) + " ms (window " + ((high - low) / 1000).toFixed(3) + " ms, limit ±" + limit + " ms)";
    if (low / 1000 > limit) { console.log("VM ahead of the host beyond the limit: " + detail); process.exit(1); }
    if (high / 1000 < -limit) { console.log("VM behind the host beyond the limit: " + detail); process.exit(1); }
    const above = high / 1000 > limit, below = low / 1000 < -limit;
    if (above && below) unknown("range crosses both limits: " + detail);
    console.log((above ? "VM ahead of the host" : "VM behind the host") + ": range crosses the limit: " + detail); process.exit(1);
  ' "$dir/clock-result" "$clock_limit" 2>/dev/null); then return 0; fi
  [ -n "$clock_reason" ] || clock_reason="unknown: invalid probe result"
  return 1
}

# terminal_command_fits <chunk count> <command arguments...>: the command line BB Terminal gets is sh -c LOADER sh, 4 loader arguments, the chunks,
# 19 fixed runner arguments and the command, which stays within 256 elements of at most 10000 characters. Sizes are counted in bytes, never less than characters.
terminal_command_fits() {
  chunk_total=$1; shift
  elements=$((4 + 4 + chunk_total + 19 + $#))
  if [ "$elements" -gt "$TERMINAL_ARGS_MAX" ]; then
    echo "slots-run: the command has $# arguments; with the runner it would be $elements elements, over the $TERMINAL_ARGS_MAX the terminal on $host accepts" >&2
    return 1
  fi
  fit_index=0
  for fit_arg; do
    fit_index=$((fit_index + 1))
    fit_size=$(printf %s "$fit_arg" | wc -c | tr -d ' ')
    if [ "$fit_size" -gt "$TERMINAL_ARG_MAX" ]; then
      echo "slots-run: command argument $fit_index has $fit_size bytes, over the $TERMINAL_ARG_MAX the terminal on $host accepts" >&2
      return 1
    fi
  done
  return 0
}

# The absolute home folder of the machine's user (bb file paths must be absolute); also makes the folder the runner keeps results in.
remote_home() {
  hterm=$(random_token 23456789abcdefghijkmnpqrstuvwxyz 10) || return 1
  hterm=term_$hterm
  # The probe only reads: it creates nothing and goes through no link. The lines are the home folder, the time on that machine (the clock the runner
  # stamps the end of its run with), that stamp read from the summary of this attempt (empty when there is none), and whether ~/.bb-slots, its
  # results folder, the result folder of this attempt or its work folder is a link (linked or clean). The return deadline is worked out from the
  # first three before anything else is read; a link means nothing is read or removed there.
  hout=$(bb terminal run --machine "$host" --id "$hterm" --timeout 60s --max-output-bytes 4096 -- sh -c 'b="$HOME/.bb-slots"; l=clean; for p in "$b" "$b/returns" "$b/returns/$1" "$b/work"; do [ ! -L "$p" ] || l=linked; done; printf "%s\n%s\n%s\n%s\n" "$HOME" "$(date +%s)" "$(if [ $l = clean ]; then sed -n "s/^ended=//p" "$b/returns/$1/ret.meta" 2>/dev/null; fi)" "$l"' slots-home "$term" 2>/dev/null)
  bb terminal close "$hterm" >/dev/null 2>&1
  printf '%s\n' "$hout" | sed -n 2p >"$dir/home.now"
  printf '%s\n' "$hout" | sed -n 3p >"$dir/home.ended"
  printf '%s\n' "$hout" | sed -n 4p >"$dir/home.link"
  hout=$(printf '%s\n' "$hout" | sed -n 1p)
  case $hout in /*) printf '%s\n' "$hout" ;; *) return 1 ;; esac
}
# The staged copy replaces each declared input in the command. Evaluated where "$@" must change: remote_prepare (to size the command) and
# remote_go (to run it); the caller's own "$@" stays as typed, so a local retry runs the original command.
rewrite_args='idx=0 n=$#
while [ "$idx" -lt "$n" ]; do
  idx=$((idx + 1)); a=$1; shift
  [ ! -f "$dir/argrw-$idx" ] || a=$(cat "$dir/argrw-$idx")
  set -- "$@" "$a"
done'
remote_go() {
  [ -z "$input_carry" ] || eval "$rewrite_args"
  register_run "$host" || return $?
  remote_run "$@"
}
# Build and check the archive on this machine before anything is sent or started on the other host.
remote_prepare() {
  root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "slots-run: the lease is on $host, but this directory is not in a git worktree" >&2; return 69; }
  here=$(pwd -P)
  case $here in "$root") rel=. ;; "$root"/*) rel=${here#"$root"/} ;; *) rel=. ;; esac
  key=$(printf %s "$root" | shasum | cut -c1-16)
  if ! term=$(random_token 23456789abcdefghijkmnpqrstuvwxyz 10); then retry=1; return 69; fi
  term=term_$term
  # Deleted tracked files are left out; the mirror drops them through its manifest.
  [ -z "$gitmode" ] || key=$key-git
  return_state_open
  capture_scratch() {
    rm -rf "$dir/files" "$dir/files0" "$dir/worktree-files" "$dir/raw1" "$dir/raw2" "$dir/status0" "$dir/status1" "$dir/status2" "$dir/paths" "$dir/hidden" "$dir/hidden-tracked" "$dir/history" "$dir/history-paths" "$dir/index-entries" "$dir/excluded" "$dir/objects" "$dir/packed" "$dir/ignored" "$dir/revisions" "$dir/reachable" "$dir/tree-objects" "$dir/index-objects" "$dir/base.json" "$dir/include-stage" "$dir/include-files" "$dir/include-files0" "$dir/upload.tar" "$dir/upload.gz" "$dir"/upload.part.* "$dir/.git"
  }
  capture_attempt=0
  while :; do
  capture_attempt=$((capture_attempt + 1))
  if [ -n "$gitmode" ]; then
    if ! git_worktree_list || ! cp "$dir/paths" "$dir/raw1" || ! history_paths >"$dir/history-paths" || ! unreadable_paths "$dir/paths" "$dir/history-paths" >"$dir/hidden" || ! source_status >"$dir/status0" || ! git_snapshot; then
      echo "slots-run: could not capture a standalone Git snapshot" >&2; setup_step=git-snapshot; retry=1; return 69
    fi
  else
    (cd "$root" && git ls-files -z -co --exclude-standard >"$dir/paths" && tr '\0' '\n' <"$dir/paths" | while IFS= read -r f; do if [ -e "$f" ] || [ -h "$f" ]; then printf '%s\n' "$f"; fi; done) >"$dir/files" || return 69
    unreadable_paths "$dir/paths" >"$dir/hidden" || return 69
  fi
  if [ -f "$dir/include-args" ]; then
    if ! node -e "$INCLUDE_JS" "$root" "$dir" stage; then setup_step=include-stage; retry=1; return 69; fi
    if [ -s "$dir/include-files" ]; then
      if ! awk 'FILENAME == ARGV[1] { included[$0] = 1; next } !($0 in included)' "$dir/include-files" "$dir/files" >"$dir/worktree-files" ||
         ! cat "$dir/worktree-files" "$dir/include-files" >"$dir/files"; then setup_step=include-stage; retry=1; return 69; fi
    fi
  fi
  # Carried inputs: copy and check them here before anything is written on the other machine.
  if [ "$capture_attempt" -eq 1 ]; then input_carry=; fi
  if [ -n "$input_plan" ] && [ "$capture_attempt" -eq 1 ]; then
    if ! SLOTS_INPUT_TOKEN=$input_token node -e "$INPUT_JS" "$dir" stage ||
       ! { COPYFILE_DISABLE=1 tar -cf "$dir/input.tar" -C "$dir/input-stage" in && node -e "$INPUT_JS" "$dir" verify; }; then
      # A late refusal (the source changed, or the copy failed its check) is named in the audit and ends in the usual setup-failed local retry.
      late=$(input_state refused); case $late in credential|symlink|not-export|limit|shell-string|output|unsafe-source) ;; *) late=unsafe-source ;; esac
      bb slots input --use "$use" --event refused --reason "$late" >/dev/null 2>&1 || :
      echo "slots-run: could not stage the declared --input ($late)" >&2; setup_step=input-stage; retry=1; return 69
    fi
    input_carry=1
    # The command sees the copy's folder in place of each declared path it named; the placeholder is expanded on the other machine.
    eval "$rewrite_args"
  fi
  # BB Terminal would refuse this command with an HTTP 400 after the files were already copied: decide here, before anything is written on the other machine.
  if ! pack_script "$RUNNER"; then
    echo "slots-run: could not pack the runner script for $host" >&2; setup_step=archive; retry=1; return 69
  fi
  runner_chunks=$packed_chunks runner_count=$packed_count runner_sum=$packed_sum
  if ! pack_script "$PL"; then
    echo "slots-run: could not pack the helper script for $host" >&2; setup_step=archive; retry=1; return 69
  fi
  pl_chunks=$packed_chunks pl_count=$packed_count pl_sum=$packed_sum
  if ! terminal_command_fits $((runner_count + pl_count)) "$@"; then retry=1; return 69; fi
  (cd "$root" && git ls-files -z -o -i --exclude-standard) >"$dir/ignored" 2>/dev/null || : >"$dir/ignored"
  # What each returnable path looks like now; a returned file overwrites only a local copy that still matches this.
  node -e "$BASE_JS" "$root" "$dir/files" "$dir/ignored" "$dir/base.json" "${SLOTS_RUN_BASELINE_MAX:-536870912}" "$dir/include-stage" "$dir/include-files" 2>/dev/null || rm -f "$dir/base.json"
  # Every attempt has a folder of its own with a managed name; the runner checks the control file `ready`, written last, before it unpacks.
  updir=${SLOTS_RUN_UPLOAD_DIR:-/tmp}/bb-slots-u-$term
  upload=$updir/upload.b64
  upload_parts=0

  if [ -n "$gitmode" ]; then
    hash=git
    worktree_files=$dir/files
    if [ -s "$dir/include-files" ]; then worktree_files=$dir/worktree-files; fi
    archive_ok=1
    { tr '\n' '\0' <"$worktree_files" >"$dir/files0" &&
      COPYFILE_DISABLE=1 tar -cf "$dir/upload.tar" -C "$root" --null -T "$dir/files0" &&
      { [ ! -s "$dir/include-files" ] || {
        tr '\n' '\0' <"$dir/include-files" >"$dir/include-files0" &&
        COPYFILE_DISABLE=1 tar -rf "$dir/upload.tar" --no-recursion -C "$dir/include-stage" --null -T "$dir/include-files0";
      }; } &&
      COPYFILE_DISABLE=1 tar -rf "$dir/upload.tar" -C "$dir" .git; } || archive_ok=
    source_status >"$dir/status2" || { setup_step=git-snapshot; retry=1; return 69; }
    (cd "$root" && git ls-files -z -co --deduplicate --exclude-standard) >"$dir/raw2" || { setup_step=git-snapshot; retry=1; return 69; }
    if ! cmp -s "$dir/status0" "$dir/status1" || ! cmp -s "$dir/status0" "$dir/status2" || ! cmp -s "$dir/raw1" "$dir/raw2"; then
      if [ "$capture_attempt" -ge 3 ]; then
        echo "slots-run: the worktree changed while it was copied: stop whatever writes to it and run again" >&2; setup_step=git-snapshot; retry=1; return 69
      fi
      echo "slots-run: the worktree changed while it was copied; copying it again" >&2
      capture_scratch
      continue
    fi
    if [ -z "$archive_ok" ]; then
      rm -f "$dir/upload.tar"
      echo "slots-run: could not archive the Git snapshot" >&2; setup_step=archive; setup_error=archive-failed; retry=1; return 69
    fi
  else
    # One archive file feeds both the hash and the upload, so what was checked is what is sent.
    # A tar that fails can leave a partial archive that still parses: its exit status decides, not the file.
    if ! tar cf "$dir/upload.tar" -C "$root" -T "$dir/files"; then
      rm -f "$dir/upload.tar"
      echo "slots-run: could not archive the worktree" >&2; setup_step=archive; setup_error=archive-failed; retry=1; return 69
    fi
    if ! hash=$(shasum <"$dir/upload.tar") || [ -z "$hash" ]; then
      rm -f "$dir/upload.tar"
      echo "slots-run: could not hash the worktree archive" >&2; setup_step=archive; retry=1; return 69
    fi
    hash=${hash%% *}
  fi
  break
  done
  if ! node -e "$ARCHIVE_JS" "$dir/upload.tar"; then rm -f "$dir/upload.tar"; input_carry=; setup_step=archive; retry=1; return 69; fi
}
# disk_min_bytes: the Slots setting diskFreeMinGb in bytes for the runner's early removal of old mirrors; empty when it is off or cannot be read.
disk_min_bytes() {
  bb slots config get diskFreeMinGb --json 2>/dev/null | node -e 'let s = ""; process.stdin.on("data", x => s += x).on("end", () => { try { const r = JSON.parse(s); const v = r.ok === true && r.data?.key === "diskFreeMinGb" ? r.data.value : undefined; if (Number.isInteger(v) && v > 0 && v <= 10000) console.log(String(v * 1e9)); } catch {} });' 2>/dev/null
  return 0
}
# The runner writes two lines about its mirror on stderr, which the terminal carries with the output: "mirror-wait <nonce> <since>" when
# another run holds it, "mirror-locked <nonce>" once it is ours. They are for this wrapper and never reach the output of the command.
MIRROR_READ_JS='
let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const r=JSON.parse(s),n=process.argv[1],t=Buffer.concat(r.chunks.map(c=>Buffer.from(c.dataBase64,"base64"))).toString();
const w=t.match(new RegExp("slots-run mirror-wait "+n+" ([0-9]+)[\\r\\n]"));console.log((w?w[1]:"-")+" "+(t.includes("slots-run mirror-locked "+n)?1:0)+" "+(r.truncated?1:0))})
'
mirror_notice() {
  now >"$dir/mirror-noticed"
  mn_at=$(node -e 'console.log(new Date(process.argv[1]*1000).toISOString().slice(0,19)+"Z")' "$1" 2>/dev/null) || mn_at=$1
  echo "slots-run: waiting for the work mirror of this worktree on ${name:-$host} since $mn_at" >&2
}
clear_mirror_wait() {
  [ -f "$dir/mirror-reported" ] || return 0
  bounded_for 10 bb slots heartbeat --use "$use" --mirror-wait 0 >/dev/null 2>&1 || return
  rm -f "$dir/mirror-reported"
}
# watch_mirror: while the wrapper follows the terminal, reads its output for those lines. A wait is said on stderr (again every 5 minutes)
# and reported to Slots until the mirror is ours. A read that failed says nothing and is tried again.
watch_mirror() {
  (
    trap '' INT TERM HUP
    step=5
    while :; do
      n=0
      while [ "$n" -lt "$step" ]; do kill -0 "$$" 2>/dev/null || exit; sleep "$interval" >/dev/null 2>&1; n=$((n + 1)); done
      bounded_for 30 bb terminal output "$term" --json >"$dir/mirror-read" 2>/dev/null || continue
      [ -s "$dir/mirror-read" ] || continue
      seen=$(node -e "$MIRROR_READ_JS" "$nonce" <"$dir/mirror-read" 2>/dev/null) || continue
      read -r since locked cut <<EOF_SEEN
$seen
EOF_SEEN
      if [ "$since" != - ]; then
        if [ ! -f "$dir/mirror-noticed" ]; then mirror_notice "$since"
        elif [ "$locked$cut" = 00 ] && [ "$(now)" -ge $(($(cat "$dir/mirror-noticed") + 300)) ]; then mirror_notice "$since"; fi
      fi
      [ "$locked$cut" = 00 ] || break
      [ "$since" != - ] || continue
      : >"$dir/mirror-reported"
      bounded_for 20 bb slots heartbeat --use "$use" --mirror-wait "$since" >/dev/null 2>&1
      step=15
    done
    # The command may run long after the lock: a report that did not arrive is sent again, so that the wait does not stay shown.
    n=0
    while [ "$n" -lt 15 ] && ! clear_mirror_wait; do n=$((n + 1)); sleep "$interval" >/dev/null 2>&1; done
    # Stays until stop_mirror_watch ends it, so its process ID never goes to another process.
    while kill -0 "$$" 2>/dev/null; do sleep "$interval" >/dev/null 2>&1; done
  ) & mirror_loop=$!
}
stop_mirror_watch() {
  [ -n "$mirror_loop" ] || return 0
  # Stopped first, so that the shell of the loop cannot report the child that is killed under it.
  kill -STOP "$mirror_loop" 2>/dev/null; pkill -KILL -P "$mirror_loop" 2>/dev/null; kill -KILL "$mirror_loop" 2>/dev/null; wait "$mirror_loop" 2>/dev/null; mirror_loop=
  clear_mirror_wait
}
# take_marks: removes the mirror lines from the captured output. A wait that no read saw is still said.
take_marks() {
  tm_since=$(LC_ALL=C sed -n "s/^slots-run mirror-wait $nonce \([0-9][0-9]*\).*/\1/p" "$dir/out" | head -n 1)
  [ -z "$tm_since" ] || [ -f "$dir/mirror-noticed" ] || mirror_notice "$tm_since"
  LC_ALL=C sed "/^slots-run mirror-wait $nonce /d; /^slots-run mirror-locked $nonce/d" "$dir/out" >"$dir/out.clean" && mv "$dir/out.clean" "$dir/out"
  calm_returns
}
remote_exec() {
  # The transfer budget starts when the transfer does, after the archive was built and checked.
  up_limit=${SLOTS_RUN_TEST_UPLOAD_LIMIT:-7200} up_deadline=$(($(now) + ${SLOTS_RUN_TEST_UPLOAD_LIMIT:-7200}))
  up_min=$(((up_limit + 59) / 60))
  if [ -n "$gitmode" ]; then
    if [ -n "$input_carry" ]; then
      # Slots records the copy before the first remote write for it, so a crash after this point is cleaned up from that record.
      if ! bb slots input --use "$use" --event staged --files "${input_files:-0}" --bytes "${input_bytes:-0}" --class "$input_classes" >/dev/null 2>"$dir/err"; then
        echo "slots-run: Slots did not accept the input copy: $(tail -n 1 "$dir/err")" >&2; setup_step=input-stage; retry=1; return 69
      fi
      input_file=$updir/input.b64
      if [ -z "$interrupted" ] && { ! gzip -c "$dir/input.tar" >"$dir/input.tgz" 2>"$dir/err" || ! base64 <"$dir/input.tgz" >"$dir/input.b64" 2>>"$dir/err"; }; then
        echo "slots-run: could not copy the input to $host: $(tail -n 1 "$dir/err")" >&2; setup_step=input-stage; retry=1; return 69
      fi
      if [ -n "$interrupted" ]; then return 130; fi
      if ! upload_write "$input_file" <"$dir/input.b64"; then
        setup_error=$(error_code "$(tail -n 1 "$dir/err")")
        remove_input_upload
        echo "slots-run: could not copy the input to $host: $(tail -n 1 "$dir/err")" >&2; setup_step=input-stage; retry=1; return 69
      fi
    fi
  fi
  upload_archive "$dir/upload.tar"
  upload_rc=$?
  if [ "$upload_rc" -eq 0 ]; then printf %s "$use" | upload_write "$updir/ready"; upload_rc=$?; fi
  if [ "$upload_rc" -eq 0 ] && [ "$(now)" -ge "$up_deadline" ]; then echo "the transfer took longer than $((up_limit / 60)) minutes" >"$dir/err"; upload_rc=1; fi
  if [ "$upload_rc" -ne 0 ]; then
    setup_error=${upload_error:-$(error_code "$(tail -n 1 "$dir/err")")}
    remove_git_upload
    if [ -n "$interrupted" ]; then return 130; fi
    echo "slots-run: could not copy the worktree to $host: ${upload_diag:-$(tail -n 1 "$dir/err")}" >&2; setup_step=${setup_step:-upload}; retry=1; return 69
  fi
  if ! nonce=$(random_token 23456789abcdefghijkmnpqrstuvwxyz 24); then remove_git_upload; setup_step=${setup_step:-upload}; retry=1; return 69; fi
  name=$(bb machine show --json "$host" 2>/dev/null | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{try{process.stdout.write(JSON.parse(s).name||"")}catch{}})' 2>/dev/null)
  echo "slots-run: running on ${name:-$host}" >&2
  if [ -s "$dir/hidden" ]; then
    printf 'slots-run: not copied to %s, this session cannot read: %s\n' "${name:-$host}" "$(LC_ALL=C tr '\001-\011\013-\037\177' '?' <"$dir/hidden" | awk '{ printf "%s%s", (NR > 1 ? ", " : ""), $0 }')" >&2
  fi
  iuse= ilease=
  if [ -n "$input_carry" ]; then
    iuse=$use ilease=$lease
    echo "slots-run: carrying ${input_files:-0} read-only input file(s), ${input_bytes:-0} bytes, to ${name:-$host}; writes to the copy are not returned, so write results in the worktree; the copy is removed after the run" >&2
  fi
  # The last point before the command can start on the other host: a signal that came in since the upload ends the run and takes the copy away.
  if [ -n "$interrupted" ]; then remove_git_upload; return 130; fi
  # The attempt may not start after its transfer budget; the runner checks the age of the parts again on its own machine.
  if [ "$(now)" -ge "$up_deadline" ]; then
    remove_git_upload
    setup_error=transfer-timeout
    echo "slots-run: could not start on $host: the transfer took longer than $((up_limit / 60)) minutes" >&2; setup_step=upload; retry=1; return 69
  fi
  disk_min=$(disk_min_bytes)
  watch_mirror
  bb terminal run --machine "$host" --id "$term" --timeout 12h --max-output-bytes 1048576 -- sh -c "$LOADER" sh "$runner_count" "$pl_count" "$runner_sum" "$pl_sum" $runner_chunks $pl_chunks "$key" "$rel" "$hash" "$upload" "$nonce" "${SLOTS_RUN_RETURN_MAX:-1073741824}" "$gitmode" "$upload_parts" "$reg" "$iuse" "$ilease" "$input_token" "$input_file" "$term" "$nosweep" "$up_min" "$up_deadline" "$disk_min" "$card" "$@" >"$dir/out" 2>&1
  code=$?
  # The return window of 30 minutes starts when the runner answers, not when this wrapper gets to read it.
  ret_start=$(now)
  stop_mirror_watch
  take_marks
  if [ -n "$interrupted" ]; then
    bb terminal close "$term" >/dev/null 2>&1; grep -v "^Terminal $term " "$dir/out"
    echo "slots-run: interrupted; files written on ${name:-$host} may not have come back; look in ~/.bb-slots/returns/$term and ~/.bb-slots/work/$key there (kept 8 days)" >&2
    return 130
  fi
  # bb prints no status line for exit 0: the captured output is the result, no terminal lookup.
  if [ "$code" -eq 0 ]; then known=1; sed "\$s/Terminal $term exited with code 0\.\$//; \${/^\$/d;}" "$dir/out"; return 0; fi
  # bb appends its status even when the command did not end its last line.
  while :; do
    last=$(tail -n 1 "$dir/out")
    case $last in
      *"Terminal $term exited with code $code.")
        known=1
        if [ "$code" -ne 124 ] && [ "$code" -ne 130 ] && setup_marker "$(tail -n 2 "$dir/out" | head -n 1)"; then retry=1; setup_error=$(error_code "$(tail -n 3 "$dir/out" | head -n 1)"); fi
        if [ -n "$retry" ]; then grep '^slots-run: differs: ' "$dir/out" >&2 || :; fi
        sed "\$s/Terminal $term exited with code $code\.\$//; \${/^$/d;}" "$dir/out" | { if [ -n "$retry" ]; then grep -v '^slots-run: differs: ' || :; else cat; fi; }
        return "$code" ;;
      *"Terminal $term is still running"*)
        if [ "$code" -eq 124 ]; then
          sed "\$s/Terminal $term is still running.*\$//; \${/^$/d;}" "$dir/out"
          bb terminal close "$term" >/dev/null 2>&1
          echo "slots-run: the run on $host timed out after 12h and was stopped" >&2; return 124
        fi ;;
    esac
    state=$(bb terminal show "$term" --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{try{let t=JSON.parse(s);if(Number.isInteger(t.exitCode)&&t.exitCode>=0&&t.exitCode<=255)console.log("exit "+t.exitCode);else if(t.status==="running")console.log("running")}catch{}})')
    case $state in
      "exit "*)
        code=${state#exit }; known=1
        if bb terminal output "$term" >"$dir/out" 2>/dev/null; then
          take_marks
          sed -E "\$s/Terminal $term (exited with code [0-9]*[.]|is still running.*)\$//; \${/^$/d;}" "$dir/out" >"$dir/scroll"
          if [ "$code" -ne 124 ] && [ "$code" -ne 130 ] && setup_marker "$(tail -n 1 "$dir/scroll")"; then retry=1; setup_error=$(error_code "$(tail -n 2 "$dir/scroll" | head -n 1)"); fi
          if [ -n "$retry" ]; then grep '^slots-run: differs: ' "$dir/scroll" >&2 || :; grep -v '^slots-run: differs: ' "$dir/scroll" || :; else cat "$dir/scroll"; fi
        else
          echo "slots-run: output of the run on ${name:-$host} is no longer available" >&2
        fi
        return "$code" ;;
      running)
        # Re-attach at most twice; a wait that keeps failing leaves the outcome unknown.
        waits=$((${waits:-0} + 1)); [ "$waits" -le 2 ] || break
        watch_mirror
        bb terminal wait "$term" --timeout 12h >"$dir/out" 2>&1; code=$?; ret_start=$(now)
        stop_mirror_watch
        take_marks
        if [ "$code" -eq 0 ]; then known=1; sed "\$s/Terminal $term exited with code 0\.\$//; \${/^\$/d;}" "$dir/out"; return 0; fi ;;
      *) break ;;
    esac
  done
  cat "$dir/out"
  bb terminal close "$term" >/dev/null 2>&1
  echo "slots-run: the run on $host failed to start or lost its machine (bb exit $code)" >&2
  return 69
}
# The files the command wrote come back only when it ended with a known exit code and this wrapper was not interrupted.
remote_run() {
  known=
  remote_exec "$@"; rcode=$?
  if [ -n "$known" ] && [ -z "$retry" ] && [ -z "$interrupted" ]; then bring_back
  elif [ -z "$retry" ] && [ -z "$interrupted" ]; then
    rs_result=no-exit-code
    echo "slots-run: files written on ${name:-$host} may not have come back; look in ~/.bb-slots/returns/$term and ~/.bb-slots/work/$key there (kept 8 days)" >&2
    input_after unknown
  fi
  return "$rcode"
}
# Internal: `slots-run --reclaim-disk <minimum free bytes>`, run by Slots' host entry on an idle machine whose free disk is low. It needs no grant, upload or
# Slots call and makes no temporary folder: it removes old work mirrors (see the Perl `reap` mode) until the work folder's volume has that much free, and prints
# exactly one line, `reclaim <ok|nothing|skipped-df|failed> <mirrors removed> <freed kilobytes>`.
if [ "${1:-}" = --reclaim-disk ]; then
  case ${2:-x} in ""|*[!0-9]*) echo "reclaim failed 0 0"; exit 64 ;; esac
  [ "$#" -eq 2 ] && [ "${#2}" -le 15 ] && [ "$2" -gt 0 ] || { echo "reclaim failed 0 0"; exit 64; }
  perl=/usr/bin/perl; [ -x "$perl" ] || perl=$(command -v perl) || perl=
  [ -n "$perl" ] && [ -n "${HOME:-}" ] || { echo "reclaim failed 0 0"; exit 69; }
  reclaim_out=$("$perl" -e "$PL" reap "$HOME/.bb-slots/work" "" 1 "$2" reclaim </dev/null 2>/dev/null) || reclaim_out=
  case $reclaim_out in
    *"
"*) reclaim_out= ;;
  esac
  if printf '%s\n' "$reclaim_out" | grep -Eq '^(ok|nothing|skipped-df|failed) [0-9]{1,9} [0-9]{1,12}$'; then echo "reclaim $reclaim_out"; else echo "reclaim failed 0 0"; fi
  exit 0
fi
dir=$(mktemp -d "${TMPDIR:-/tmp}/slots-run.XXXXXX") || exit 70
trap 'cleanup "$?"' EXIT
interrupt() {
  interrupted=1 signalled=1
  if [ -n "$acquire_pid" ] && [ -z "$acquire_signalled" ]; then
    acquire_signalled=1
    kill -TERM "$acquire_pid" 2>/dev/null || :
  fi
}
trap interrupt INT TERM HUP
nosweep=
pool=heavy job= est= priority= timeout= place=project needs= host= interrupted= retry= setup_step= setup_error= gitmode= check_clock= clock_fallback= why= retry_of= explicit_local= local_reason= target_host= placement_flag=
while [ "$#" -gt 0 ]; do
  case $1 in
    --) shift; break ;;
    --spill) placement_flag=1; place=auto; explicit_local=; shift; if [ "${1:-}" = auto ]; then shift; fi ;;
    --anywhere) placement_flag=1; place=auto; explicit_local=; shift ;;
    --local) placement_flag=1; place=local; explicit_local=1; shift ;;
    --local-reason) placement_flag=1; shift; [ "$#" -gt 0 ] || exit 64; local_reason=$1; shift ;;
    --target-host) shift; [ "$#" -gt 0 ] || exit 64
      case $1 in ""|*[!A-Za-z0-9._-]*) echo "slots-run: --target-host requires a configured host ID" >&2; exit 64 ;; esac
      target_host=$1; shift ;;
    --git) gitmode=1; shift ;;
    --no-sweep) nosweep=1; shift ;;
    --include) shift; [ "$#" -gt 0 ] || { echo "slots-run: --include needs a path relative to the worktree root" >&2; exit 64; }
      printf '%s\0' "$1" >>"$dir/include-args" || exit 70; shift ;;
    --input) shift; [ "$#" -gt 0 ] || { echo "slots-run: --input needs a path" >&2; exit 64; }
      printf '%s\0' "$1" >>"$dir/input-args" || exit 70; shift ;;
    --check-docker-clock) check_clock=1; shift ;;
    --needs) shift; [ "$#" -gt 0 ] || exit 64; needs=$1; shift ;;
    --pool|--job|--est|--priority|--timeout)
      option=$1; shift; [ "$#" -gt 0 ] || exit 64
      case $option in
        --pool) pool=$1 ;; --job) job=$1 ;; --est) est=$1 ;;
        --priority) priority=$1 ;; --timeout) timeout=$1 ;;
      esac
      shift ;;
    *) exit 64 ;;
  esac
done
[ "$#" -gt 0 ] && [ -n "$job" ] && [ -n "$est" ] || exit 64
if [ -n "$target_host" ] && { [ "$pool" != heavy ] || [ -n "$placement_flag" ]; }; then
  echo "slots-run: --target-host requires the heavy pool without other placement flags" >&2
  exit 64
fi
if [ -f "$dir/include-args" ]; then
  if [ -z "$gitmode" ] || ! include_root=$(git rev-parse --show-toplevel 2>/dev/null); then
    echo "slots-run: --include requires --git and a path relative to a Git worktree root" >&2
    exit 64
  fi
  node -e "$INCLUDE_JS" "$include_root" "$dir" check || exit 64
fi
# --input: validate the declared files before acquire. Off, or refused for any reason, leaves the run to the ordinary outside-path rule with its arguments unchanged.
input_enabled= input_refused= input_matched= input_plan= input_files= input_bytes= input_classes= input_file=
input_token=$(random_token a-z0-9 16) || exit 70
input_token=@bb-slots-input-$input_token@
input_state() { sed -n "s/^$1=//p" "$dir/input-state"; }
if [ -f "$dir/input-args" ]; then
  if [ "$pool" != heavy ] || [ -z "$gitmode" ] || ! git rev-parse --show-toplevel >/dev/null 2>&1; then
    echo "slots-run: --input requires --git, the heavy pool and a Git worktree" >&2
    exit 64
  fi
  printf '%s\0' "$@" >"$dir/argv0" || exit 70
  bb slots config show --json >"$dir/input-config" 2>/dev/null || : >"$dir/input-config"
  SLOTS_INPUT_TOKEN=$input_token node -e "$INPUT_JS" "$dir" check || printf 'enabled=1\nrefused=unsafe-source\n' >"$dir/input-state"
  [ "$(input_state enabled)" != 1 ] || input_enabled=1
  if [ -z "$input_enabled" ]; then
    echo "slots-run: --input ignored: input transport is off (operator setting inputTransport); a path outside the worktree keeps the run local" >&2
  else
    input_refused=$(input_state refused)
    if [ -n "$input_refused" ] && [ -n "$target_host" ]; then
      echo "slots-run: not running on target $target_host: the declared input was not carried ($input_refused)" >&2
      exit 69
    fi
    if [ -z "$input_refused" ]; then
      input_matched=$(input_state matched)
      [ -z "$(input_state unused)" ] || [ "$(input_state unused)" = 0 ] || echo "slots-run: a declared --input is not named by the command and is not carried" >&2
    fi
  fi
fi
safe_word() (
  LC_ALL=C; export LC_ALL
  [ "${#1}" -le 64 ] || return 1
  case $1 in ''|*[!A-Za-z0-9._+/-]*) return 1 ;; esac
)
command_name=
if safe_word "$1"; then command_name=${1##*/}; fi
case $command_name in
  [!A-Za-z0-9_]*|*[!A-Za-z0-9_.-]*) command_name= ;;
esac
[ "${#command_name}" -le 64 ] || command_name=
# Return a category only. Check complete directory prefixes, never store the path.
path_class() {
  storage_root=
  if [ -n "${BB_THREAD_STORAGE:-}" ]; then
    storage_root=$(cd "$BB_THREAD_STORAGE" 2>/dev/null && pwd -P) || storage_root=
  fi
  if [ -n "$storage_root" ]; then
    case $1 in "$storage_root"|"$storage_root"/*) echo thread-storage; return ;; esac
  fi
  case $1 in
    /dev/*) echo device; return ;;
    /tmp|/tmp/*|/private/tmp|/private/tmp/*) echo temporary; return ;;
  esac
  temp_root=$(cd "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P) || temp_root=
  if [ -n "$temp_root" ]; then
    case $1 in "$temp_root"|"$temp_root"/*) echo temporary; return ;; esac
  fi
  # The repository identifies its own registered worktrees. Unrelated clones
  # have no reliable role or origin label here.
  if [ -n "$root" ]; then
    checkout_class=$(git -C "$root" worktree list --porcelain 2>/dev/null | SLOTS_SCAN_ROOT="$root" SLOTS_SCAN_PATH="$1" awk '
      /^worktree / {
        dir = substr($0, 10)
        if (dir != ENVIRON["SLOTS_SCAN_ROOT"] && length(dir) > best &&
            (ENVIRON["SLOTS_SCAN_PATH"] == dir || index(ENVIRON["SLOTS_SCAN_PATH"], dir "/") == 1)) {
          best = length(dir)
          kind = seen ? "other-worktree" : "main-checkout"
        }
        seen = 1
      }
      END { if (best) print kind }')
    if [ -n "$checkout_class" ]; then echo "$checkout_class"; return; fi
  fi
  home_root=
  if [ -n "${HOME:-}" ]; then
    home_root=$(cd "$HOME" 2>/dev/null && pwd -P) || home_root=
  fi
  if [ -n "$home_root" ]; then
    case $1 in "$home_root"|"$home_root"/*) echo home; return ;; esac
  fi
  echo other
}

outside_hint() {
  echo "slots-run: keeping local because a command or argument names a path outside the worktree; write inside the worktree, use --include for an ignored in-tree input, or --input <path> for a read-only file in your thread-storage slots-inputs folder (operator opt-in)" >&2
}
root=$(git rev-parse --show-toplevel 2>/dev/null) || { root=; place=local; why=${why:-not-git}; echo "slots-run: keeping local because this directory is not in a git worktree; run from the project worktree to allow remote placement" >&2; }
# Inspect the executable as well as arguments. A command without a path is resolved
# through PATH on the selected machine, as before.
first=1 path_trigger= detected_class= idx=0
if [ "$why" = not-git ]; then
  path_trigger=cwd
  detected_class=$(path_class "$(pwd -P)")
fi
for arg in "$@"; do
  idx=$((idx + 1))
  path=$arg
  if [ "$first" != 1 ]; then
    case $path in /*|./*|../*|'~/'*) ;; *=*) path=${path#*=} ;; esac
  fi
  # A trailing slash can hide a symlink from test -L or mask a final ..
  while [ "$path" != / ] && [ "${path%/}" != "$path" ]; do path=${path%/}; done
  if [ "$first" != 1 ] && [ -L "$path" ]; then
    case $path in /*) ;; *) path=./$path ;; esac
  fi
  path_is_command=$first
  first=0
  # A declared input the command names exactly is carried, not outside the worktree.
  case " $input_matched " in *" $idx "*) continue ;; esac
  case $path in
    '~/'*) path=$HOME/${path#\~/} ;;
    /*) ;;
    -*) continue ;;
    .|..|*/*)
      resolved=
      if [ -L "$path" ]; then
        resolved=$(realpath "$path" 2>/dev/null) || resolved=
      else
        case $path in .|..|*/.|*/..) resolved=$(cd "$path" 2>/dev/null && pwd -P) || resolved= ;; esac
      fi
      if [ -n "$root" ] && [ -n "$resolved" ]; then
        case $resolved in "$root"|"$root"/*) continue ;; esac
      fi
      # Relative arguments may name outputs whose parent does not exist yet.
      # Check the nearest existing parent for a path through an outside symlink.
      relative_parent=$(dirname "$path")
      while [ ! -d "$relative_parent" ] && [ ! -L "$relative_parent" ]; do
        relative_parent=$(dirname "$relative_parent")
      done
      parent=$(cd "$relative_parent" 2>/dev/null && pwd -P) || parent=
      if [ -n "$root" ] && [ -n "$parent" ] && [ ! -L "$path" ]; then
        case $parent in "$root"|"$root"/*)
          case $path in ..|*/..) ;; *) continue ;; esac ;;
        esac
      fi
      path=$PWD/$path ;;
    *) continue ;;
  esac
  parent=$(cd "$(dirname "$path")" 2>/dev/null && pwd -P) || parent=
  case $path in *"/../"*|*/..|*/./*) parent= ;; esac
  if [ -n "$root" ] && [ -n "$parent" ] && [ ! -L "$path" ]; then
    case $parent in "$root"|"$root"/*) continue ;; esac
  fi
  if [ -z "$path_trigger" ]; then
    if [ "$path_is_command" = 1 ]; then
      path_trigger=executable
    else
      case $arg in
        --output=*|--output-file=*|--out-dir=*|--output-dir=*) path_trigger=output ;;
        --report=*|--report-file=*|--report-dir=*) path_trigger=report ;;
        *) path_trigger=argument ;;
      esac
    fi
    if [ -n "$parent" ]; then path=$parent/${path##*/}; fi
    detected_class=$(path_class "$path")
  fi
  place=local; why=${why:-outside-path}
  outside_hint
done
# A declared input that cannot be carried keeps the run local under the ordinary outside-path rule, whether or not the detector saw the path.
if [ -n "$input_refused" ] && [ -z "$why" ] && [ -z "$explicit_local" ]; then
  place=local why=outside-path
  [ -n "$path_trigger" ] || { path_trigger=argument; detected_class=unknown; }
  outside_hint
fi
if [ -n "$input_matched" ]; then
  input_plan=1 input_files=$(input_state files) input_bytes=$(input_state bytes) input_classes=$(input_state classes)
fi
acquire_cli() {
  set -- --pool "$pool" --job "$job" --est "$est" --wrapper-version "$wrapper_version"
  if [ "$pool" = heavy ] && [ -n "$command_name" ]; then set -- "$@" --command-name "$command_name"; fi
  if [ "$pool" = heavy ] && [ -n "$path_trigger" ]; then
    set -- "$@" --path-trigger "$path_trigger" --path-class "$detected_class"
  fi
  [ -z "$priority" ] || set -- "$@" --priority "$priority"
  [ -z "$timeout" ] || set -- "$@" --timeout "$timeout"
  if [ -n "$target_host" ]; then
    set -- "$@" --target-host "$target_host" --json
    [ -z "$check_clock" ] || set -- "$@" --clock-check
    [ -z "$needs" ] || set -- "$@" --needs "$needs"
    # bb can launch a separate daemon client. Put only this acquire in its own
    # process group so cancellation reaches the client as well as the launcher.
    exec node -e '
      const { spawn } = require("node:child_process");
      const parent = Number(process.argv[1]);
      if (process.ppid !== parent) process.exit(130);
      const child = spawn("bb", ["slots", "acquire", ...process.argv.slice(2)], {
        detached: true, stdio: ["ignore", "inherit", "inherit"],
      });
      let cancelled = false;
      function signalGroup(signal) {
        if (!child.pid) return false;
        try { process.kill(-child.pid, signal); return true; }
        catch { return false; }
      }
      function cancel() {
        if (cancelled) return;
        cancelled = true;
        signalGroup("SIGTERM");
        const deadline = Date.now() + 5000;
        const timer = setInterval(() => {
          if (signalGroup(0) && Date.now() < deadline) return;
          signalGroup("SIGKILL");
          clearInterval(timer);
          process.exitCode = 130;
        }, 25);
      }
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, cancel);
      // A killed wrapper cannot forward a signal, but this supervisor can
      // detect reparenting and cancel the outstanding acquire.
      const ownerCheck = setInterval(() => { if (process.ppid !== parent) cancel(); }, 100);
      ownerCheck.unref();
      child.on("error", error => { console.error(error.message); process.exitCode = 70; });
      child.on("exit", (code, signal) => {
        if (!cancelled) process.exitCode = code ?? (128 + (require("node:os").constants.signals[signal] ?? 0));
      });
    ' -- "$$" "$@"
  fi
  # The command runs here, so a local-model use pins this Mac rather than taking another device.
  [ "$pool" != local-model ] || set -- "$@" --device local
  [ "$pool" != heavy ] || set -- "$@" --place "$place"
  if [ "$pool" = heavy ] && [ -n "$explicit_local" ]; then
    set -- "$@" --local
    [ -z "$local_reason" ] || set -- "$@" --local-reason "$local_reason"
  fi
  # The server records why a heavy run stays here; a retry also names the remote use it replaces.
  [ "$pool" != heavy ] || [ "$place" != local ] || [ -z "$why" ] || set -- "$@" --why "$why"
  [ -z "$retry_of" ] || set -- "$@" --retry-of "$retry_of"
  [ -z "$check_clock" ] || [ "$pool" != heavy ] || { [ "$place" = local ] && { [ -z "$explicit_local" ] || [ -n "$why" ]; }; } || set -- "$@" --clock-check
  [ -z "$needs" ] || set -- "$@" --needs "$needs"
  bb slots acquire "$@" --grant-host
}
grant_marker() {
  printf 'slots-run: grant use %s lease %s host %s\n' "$use" "$lease" "$1" >&2
}
acquire() {
# The card key of the calling thread, when Slots knows one; it names Go test processes.
card=
if [ -n "$target_host" ]; then
  [ -z "$interrupted" ] || return 130
  # The foreground shell can handle a signal while waiting for this child.
  acquire_signalled=
  acquire_cli >"$dir/acquire" &
  acquire_pid=$!
  if [ -n "$interrupted" ]; then interrupt; fi
  pending_acquire=$acquire_pid
  wait "$pending_acquire"; status=$?
  acquire_pid=
  if [ -n "$interrupted" ] && [ "$status" -gt 128 ]; then
    # The supervisor keeps its process group bounded while the CLI cancels.
    while kill -0 "$pending_acquire" 2>/dev/null; do wait "$pending_acquire" 2>/dev/null; done
  fi
  line=$(cat "$dir/acquire")
else
  line=$(acquire_cli)
  status=$?
fi
if [ "$status" -ne 0 ] && { [ -z "$target_host" ] || [ -z "$interrupted" ]; }; then
  [ -z "$line" ] || printf '%s\n' "$line" >&2
  exit "$status"
fi
if [ -n "$target_host" ]; then
  # Return a validated use ID even on a malformed grant, so EXIT can clean it up.
  fields=$(printf "%s" "$line" | node -e '
    try {
      const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const data = result.ok === true ? result.data : null;
      if (typeof data?.useId !== "string" || !/^use-\d+$/.test(data.useId)) process.exit(1);
      const lease = data.lease;
      if (data.kind !== "leased" || typeof lease?.id !== "string" || !/^lease-\d+$/.test(lease.id) ||
        lease.hostId !== process.argv[1] || !["local", "remote"].includes(lease.placement) ||
        !Number.isSafeInteger(data.renewSeconds) || data.renewSeconds <= 0) {
        console.log(data.useId, "invalid");
      } else {
        const card = typeof data.card === "string" && /^[A-Z0-9-]+$/.test(data.card) ? data.card : "";
        console.log(data.useId, lease.id, data.renewSeconds, lease.placement, card);
      }
    } catch { process.exit(1); }
  ' "$target_host") || fields=
  read -r use lease renew execution card <<EOF_TARGET
$fields
EOF_TARGET
  if [ -n "$interrupted" ]; then return 130; fi
  if [ -z "$use" ] || [ "$lease" = invalid ]; then
    echo "slots-run: acquire did not return a valid grant for target $target_host; refresh the wrapper and Slots" >&2
    return 70
  fi
  host=
  [ "$execution" = local ] || host=$target_host
  grant_marker "$target_host"
  return 0
fi
case $line in *'
'*) exit 70 ;; esac
read -r label use label2 lease label3 renew label4 grant_host extra <<EOF_LINE
$line
EOF_LINE
case $use in use-*) digits=${use#use-} ;; *) exit 70 ;; esac
case $digits in ''|*[!0-9]*) use=; exit 70 ;; esac
case $lease in lease-*) digits=${lease#lease-} ;; *) use=; exit 70 ;; esac
case $digits in ''|*[!0-9]*) use=; exit 70 ;; esac
case $renew in ''|*[!0-9]*|0) use=; exit 70 ;; esac
[ "$renew" -gt 0 ] 2>/dev/null || { use=; exit 70; }
[ "$label" = use ] && [ "$label2" = lease ] && [ "$label3" = renew ] || { use=; exit 70; }
case $extra in
  '') ;;
  'card '*) card=${extra#card } ;;
  *) use=; exit 70 ;;
esac
case $card in *[!A-Z0-9-]*) use=; exit 70 ;; esac
case $grant_host in ''|*[!A-Za-z0-9._-]*) return 70 ;; esac
case $label4 in
  local-host) host= ;;
  host)
    { [ "$place" != local ] || { [ -n "$explicit_local" ] && [ -z "$why" ]; }; } || return 70
    host=$grant_host ;;
  *) return 70 ;;
esac
grant_marker "$grant_host"
}
acquire || exit $?
[ -z "$input_refused" ] || bb slots input --use "$use" --event refused --reason "$input_refused" >/dev/null 2>&1 || :
start_heartbeat() {
start=$(ps -o lstart= -p "$$" 2>/dev/null) || start=
(
  trap '' INT TERM HUP
  while :; do
    n=0
    while [ "$n" -lt "$renew" ]; do
      [ ! -e "$dir/stop" ] && kill -0 "$$" 2>/dev/null || exit
      sleep "$interval"; n=$((n + 1))
    done
    [ ! -e "$dir/stop" ] && kill -0 "$$" 2>/dev/null || exit
    if [ -n "$start" ]; then
      # A group signal can interrupt ps even though this loop ignores it. Retry the identity check before renewing.
      current=$(ps -o lstart= -p "$$" 2>/dev/null) || continue
      [ -n "$current" ] && [ "$current" = "$start" ] || exit
    fi
    bb slots heartbeat --use "$use" >/dev/null 2>&1 & hp=$!
    n=0
    while kill -0 "$hp" 2>/dev/null && [ "$n" -lt 20 ]; do
      if [ -e "$dir/stop" ]; then kill -KILL "$hp" 2>/dev/null; wait "$hp" 2>/dev/null; exit; fi
      sleep "$interval"; n=$((n + 1))
    done
    if kill -0 "$hp" 2>/dev/null; then kill -KILL "$hp" 2>/dev/null; fi
    wait "$hp" 2>/dev/null; result=$?
    [ "$result" -ne 2 ] || exit
  done
) & loop=$!
}
# register_run [host]: asks Slots for a one-time registration id for this use; a remote run names its host, which Slots checks
# against the lease. Without an id (an older Slots, the sweep off, an unsupported host, a failed call) the command runs exactly
# as before and is never reported.
reg=
register_run() {
  reg=
  [ -n "$use" ] || return 0
  # A local run on a terminal keeps the plain run (see run_grouped) and writes no proof, so it is not registered either.
  [ -n "$1" ] || [ ! -t 0 ] || return 0
  out=$(bb slots run register --use "$use" ${1:+--host "$1"} 2>/dev/null) || return 0
  read -r first second _ <<EOF_REG
$out
EOF_REG
  if [ "$first" = none ] && [ "$second" = registry-full ]; then
    echo "slots-run: the orphan registry on ${1:-${grant_host:-${target_host:-local}}} is full; the run was not started" >&2
    return 69
  fi
  case $first in reg-????????????????????????) case ${first#reg-} in *[!a-z0-9]*) ;; *) reg=$first ;; esac ;; esac
  return 0
}
# Prepare a unique lock without changing the environment of the wrapper.
tmp_prepare() {
  tmp_name= tmp_folder= tmp_lockfile= tmp_name_to_cancel= tmp_root=$HOME/.bb-slots/tmp
  perl=/usr/bin/perl; [ -x "$perl" ] || perl=$(command -v perl) || return 1
  tmp_token=$(random_token 23456789abcdefghijkmnpqrstuvwxyz 24) || return 1
  tmp_name=local-$tmp_token
  tmp_lockfile=$tmp_root/$tmp_name.flock tmp_folder=$tmp_root/$tmp_name
  [ -z "${SLOTS_RUN_TEST_TMP_BEFORE_CREATE:-}" ] || "$SLOTS_RUN_TEST_TMP_BEFORE_CREATE" "$tmp_lockfile"
  "$perl" -e "$PL" tmpcreate "$tmp_root" "$tmp_name" >/dev/null 2>&1 || { tmp_name=; return 1; }
  if [ -L "$tmp_lockfile" ] || ! ( : >>"$tmp_lockfile" ) 2>/dev/null; then
    "$perl" -e "$PL" tmpcancel "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :; tmp_name=; return 1
  fi
  return 0
}
tmp_warn() { echo "slots-run: per-run temp folder unavailable (setup failed); using the machine temp folder" >&2; }
tmp_sweep() { [ -n "$nosweep" ] || [ -z "${perl:-}" ] || "$perl" -e "$PL" tmpsweep "$tmp_root" "$tmp_name" 7>&- >/dev/null 2>&1 || :; }
# Reserve only a currently closed descriptor. If all candidates are occupied,
# the caller uses the fail-open path rather than consuming a descriptor.
tmp_choose_savefd() {
  tmp_savefd=
  for tmp_candidate in 3 4 5 6 8; do
    if ! (: <&"$tmp_candidate") 2>/dev/null && ! (: >&"$tmp_candidate") 2>/dev/null; then tmp_savefd=$tmp_candidate; return 0; fi
  done
  return 1
}
tmp_with_saved_stderr() {
  case $tmp_savefd in
    3) "$@" 3>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
    4) "$@" 4>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
    5) "$@" 5>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
    6) "$@" 6>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
    8) "$@" 8>&2 2>/dev/null 7>>"$tmp_lockfile" ;;
  esac
}
tmp_restore_stderr() {
  exec 2>&"$tmp_savefd"
  # The value comes only from the fixed numeric candidate list above.
  eval "exec ${tmp_savefd}>&-"
}
# go_shim: succeeds when this run has a card and its go shim was written into the per-run temp folder.
go_shim() { [ -n "$card" ] && "$perl" -e "$PL" goshim "$tmp_folder" "$card" </dev/null >/dev/null 2>&1; }
# A registered local command runs under a small supervisor (perl, mode execsup) that leads a process group of its own, so the
# whole run can be told apart later. Signals sent to this wrapper are forwarded to that group; if this wrapper is killed
# outright, the supervisor notices and ends the group. A terminal on stdin keeps the plain run: a background group could not read it.
run_grouped() {
  tmp_ready= tmp_opened= tmp_rc=
  if tmp_prepare; then
    [ -z "${SLOTS_RUN_TEST_TMP_BEFORE_OPEN:-}" ] || "$SLOTS_RUN_TEST_TMP_BEFORE_OPEN" "$tmp_lockfile"
    tmp_grouped_opened() {
      tmp_restore_stderr
      tmp_opened=1
      if "$perl" -e "$PL" lock 7 "$tmp_lockfile" plain >/dev/null 2>&1 && mkdir -m 700 "$tmp_folder" 2>/dev/null; then
        tmp_ready=1; tmp_sweep
      else
        exec 7>&-; "$perl" -e "$PL" tmpcancel "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :; tmp_name=; tmp_sweep; tmp_warn
      fi
      run_grouped_launch "$@"; tmp_rc=$?
    }
    if tmp_choose_savefd && tmp_with_saved_stderr tmp_grouped_opened "$@"; then :; fi
    if [ -z "$tmp_opened" ]; then
      "$perl" -e "$PL" tmpcancel "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :; tmp_name=; tmp_sweep; tmp_warn
      run_grouped_launch "$@"; tmp_rc=$?
    fi
  else tmp_sweep; tmp_warn; if [ -n "${perl:-}" ]; then run_grouped_launch "$@"; else "$@"; fi; tmp_rc=$?; fi
  return "$tmp_rc"
}
run_grouped_launch() {
  gpid= gsig=
  proof_status=${SLOTS_RUN_TEST_PROOF_STATUS:-$dir/proof-status}
  # The handshake helper is signalled before its children: once its bind call is gone it would otherwise publish the answer and let the command start.
  fwd_group() { signalled=1; [ -z "${hp:-}" ] || { kill "$hp" 2>/dev/null || :; pkill -P "$hp" 2>/dev/null || :; }; interrupted=1; [ -n "$gpid" ] || gsig=$1; [ -z "$gpid" ] || kill -s "$1" -- "-$gpid" 2>/dev/null || kill -s "$1" "$gpid" 2>/dev/null; }
  trap "fwd_group HUP" HUP; trap "fwd_group INT" INT; trap "fwd_group TERM" TERM
  # A background command in some shells (dash) gets its fd 0 replaced before `<&0` is read, so the supervisor would see EOF. With an
  # open stdin it is copied to fd 9 first and the supervisor reads the copy, closed again in the child. Only this group holds the copy:
  # the redirection of the group is undone right after the PID is known, which also restores the caller's own fd 9. The cost: in this
  # registered path an fd 9 passed in by the caller is not visible to the command. A closed stdin keeps the earlier launch, no copy;
  # the probe copies to fd 9 because `<&0` onto fd 0 itself is never checked by a shell.
  go_path=
  if [ -n "$tmp_ready" ] && go_shim; then go_path=$tmp_folder/.slots-go; fi
  tmp_execsup() {
    [ -z "$go_path" ] || PATH=$go_path:$PATH
    if [ -n "$tmp_ready" ]; then TMPDIR=$tmp_folder exec "$perl" -e "$PL" execsup "$reg" "$$" "$proof_status" "$@"
    else exec "$perl" -e "$PL" execsup "$reg" "$$" "$proof_status" "$@"; fi
  }
  if (: 9<&0) 2>/dev/null; then
    { tmp_execsup "$@" <&9 9<&- & gpid=$!; } 9<&0
  else
    tmp_execsup "$@" <&0 &
    gpid=$!
  fi
  if [ -n "$tmp_ready" ]; then
    exec 7>&-
    [ -z "${SLOTS_RUN_TEST_TMP_LAUNCHER_CLOSED:-}" ] || : > "$SLOTS_RUN_TEST_TMP_LAUNCHER_CLOSED"
  fi
  (
    b_pid= b_watch=
    trap '[ -z "${b_pid:-}" ] || { kill -KILL "$b_pid" 2>/dev/null; wait "$b_pid" 2>/dev/null; }; [ -z "${b_watch:-}" ] || kill -USR1 "$b_watch" 2>/dev/null; exit 130' HUP INT TERM
    n=0
    while [ ! -s "$proof_status" ] && [ "$n" -lt 100 ]; do sleep 0.05; n=$((n + 1)); done
    if [ -s "$proof_status" ]; then
      IFS= read -r code < "$proof_status"
      case "$code" in ps|runs-dir|write|other)
        bounded_for 6 bb slots run bind --use "$use" --reg "$reg" --pid "$gpid" --launcher "$$" --why "$code" >/dev/null 2>&1 && echo bound > "$proof_status.result" || echo failed > "$proof_status.result"
        : > "$proof_status.done" ;;
      esac
    fi
  ) & hp=$!
  # A signal that came before the supervisor was known is passed on now.
  [ -z "$gsig" ] || { sig=$gsig; gsig=; fwd_group "$sig"; }
  # A signal ends `wait` with 128+signal. Ask again after such a status, not while `kill -0` finds the supervisor: the shell may have reaped it
  # already (dash does so after any command), and it keeps the status until asked. A status up to 128 is the one of the supervisor, even when a
  # signal came right after `wait` returned: asking again would lose it. The supervisor may itself exit 127.
  while :; do
    signalled=; wait "$gpid"; grc=$?
    [ -n "$signalled" ] && [ "$grc" -gt 128 ] || break
  done
  n=0
  while kill -0 "$hp" 2>/dev/null && [ "$n" -lt 200 ]; do sleep 0.05; n=$((n + 1)); done
  if kill -0 "$hp" 2>/dev/null; then pkill -P "$hp" 2>/dev/null || :; kill "$hp" 2>/dev/null || :; fi
  wait "$hp" 2>/dev/null || :; hp=
  code=unknown; [ ! -s "$proof_status" ] || IFS= read -r code < "$proof_status"
  if [ "$code" != ok ] && [ ! -f "$HOME/.bb-slots/runs/$reg.json" ] && ! grep -qx bound "$proof_status.result" 2>/dev/null; then
    echo "slots-run: process proof not recorded ($code); an abandoned process of this run will not be found" >&2
  fi
  gpid=
  trap interrupt INT TERM HUP
  return "$grc"
}
run_local() {
  if [ -n "$gitmode" ] || [ -n "$clock_fallback" ]; then echo "slots-run: placement=local" >&2; fi
  if [ -n "$reg" ] && [ ! -t 0 ]; then run_grouped "$@"; return; fi
  if ! tmp_prepare; then tmp_sweep; tmp_warn; "$@"; return; fi
  tmp_opened=
  [ -z "${SLOTS_RUN_TEST_TMP_BEFORE_OPEN:-}" ] || "$SLOTS_RUN_TEST_TMP_BEFORE_OPEN" "$tmp_lockfile"
  tmp_local_opened() {
    tmp_restore_stderr
    tmp_opened=1
    if "$perl" -e "$PL" lock 7 "$tmp_lockfile" plain >/dev/null 2>&1 && mkdir -m 700 "$tmp_folder" 2>/dev/null; then
      tmp_sweep
      if go_shim; then PATH=$tmp_folder/.slots-go:$PATH TMPDIR=$tmp_folder "$@"; tmp_rc=$?
      else TMPDIR=$tmp_folder "$@"; tmp_rc=$?; fi
    else
      tmp_name_to_cancel=$tmp_name; tmp_name=
      exec 7>&-
      tmp_sweep; tmp_warn; "$@"; tmp_rc=$?
    fi
  }
  if tmp_choose_savefd && tmp_with_saved_stderr tmp_local_opened "$@"; then :; fi
  if [ -z "$tmp_opened" ]; then
    tmp_name_to_cancel=$tmp_name; tmp_name=
    tmp_sweep; tmp_warn; "$@"; tmp_rc=$?
  fi
  if [ -n "${tmp_name_to_cancel:-}" ]; then "$perl" -e "$PL" tmpcancel "$tmp_root" "$tmp_name_to_cancel" >/dev/null 2>&1 || :; fi
  "$perl" -e "$PL" tmprm "$tmp_root" "$tmp_name" >/dev/null 2>&1 || :
  tmp_name=
  return "$tmp_rc"
}
if [ -n "$target_host" ] && [ -n "$interrupted" ]; then exit 130; fi
if [ -n "$target_host" ] && [ -n "$host" ] && [ -n "$why" ]; then
  echo "slots-run: cannot run on target $target_host because $why requires local execution" >&2
  exit 69
fi
start_heartbeat
prepared=0
if [ -n "$host" ]; then
  remote_prepare "$@"; prepared=$?
  # A signal recorded while the archive was built stops the run here, whether or not the build succeeded, before any clock probe or upload.
  [ -z "$interrupted" ] || exit 130
fi
if [ -n "$host" ] && [ -n "$check_clock" ] && [ "$prepared" -eq 0 ]; then
  if ! clock_gate; then
    [ -z "$interrupted" ] || exit 130
    if [ -n "$target_host" ]; then
      echo "slots-run: Docker clock skew $clock_reason; stopping on target $target_host" >&2
      exit 69
    fi
    echo "slots-run: Docker clock skew $clock_reason; retrying locally" >&2
    retry=1; clock_fallback=1
  fi
  [ -z "$interrupted" ] || exit 130
fi
if [ -n "$clock_fallback" ]; then rm -f "$dir/upload.tar"; input_carry=; status=69
elif [ -n "$host" ]; then
  if [ "$prepared" -ne 0 ]; then status=$prepared; else remote_go "$@"; status=$?; fi
else if register_run; then run_local "$@"; status=$?; else status=$?; fi
fi
if [ -n "$target_host" ] && [ -n "$host" ] && [ -n "$interrupted" ]; then exit 130; fi
if [ -n "$retry" ] && [ -z "$interrupted" ]; then
  if [ "$setup_error" = mirror-unreturned ]; then
    echo "slots-run: on $host: an earlier run left files only in the mirror on that machine; do not interrupt a remote run while its result returns; save them with: bb slots mirror recover --host $host --worktree '${root:-.}' --dry-run, then the same without --dry-run (it saves the files into a verified backup on that machine and removes the marker; the marker also expires 8 days after its last stamp); this run does not refresh that mirror" >&2
  fi
  if [ -n "$target_host" ]; then
    echo "slots-run: remote setup failed; stopping on target $target_host" >&2
    exit 69
  fi
  if [ -z "$clock_fallback" ]; then echo "slots-run: remote setup failed before the command started; retrying locally" >&2; fi
  : > "$dir/stop"; kill "$loop" 2>/dev/null; wait "$loop" 2>/dev/null; loop=
  retry_of=$use; if [ -n "$clock_fallback" ]; then why=docker-clock; else why=setup-failed; fi
  done_step=
  [ "$why" != setup-failed ] || done_step=$setup_step
  finish_use "$why" "$done_step"; use=; host=; setup_step=; setup_error=; rm -f "$dir/stop"
  place=local; explicit_local=; retry=
  if [ -n "$clock_fallback" ] && [ -n "$interrupted" ]; then exit 130; fi
  acquire || exit $?
  if [ -n "$clock_fallback" ] && [ -n "$interrupted" ]; then exit 130; fi
  start_heartbeat
  if register_run; then run_local "$@"; status=$?; else status=$?; fi
fi
exit "$status"
