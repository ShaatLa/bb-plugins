import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { INPUT_CLEANUP_RESULTS, type InputCleanupResult } from "./contract.js";

/**
 * Runs on the machine that holds the copy. Removes `~/.bb-slots/input-staging/<use>` only while it holds that use's flock exclusively
 * (the runner and the command it started hold it for as long as they live), and only when the directory is provably this use's:
 * its `owner` file names it, or nothing but a half-written owner file is there. Never follows a link; one result word on stdout.
 * Under that lock it also writes a terminal fence into the lock file, even when nothing was staged yet: a runner that gets the lock
 * afterwards sees the fence and stops before it creates anything, so a cleanup that ran before the runner started cannot be undone by it.
 * The lock must still be the file at its path once held, and the directory's kind is read only after the lock is taken.
 * Perl because Node has no flock; the runner on these machines already needs it.
 */
export const INPUT_CLEANER = String.raw`
use strict; use warnings; use Fcntl qw(:flock O_RDWR O_CREAT O_NOFOLLOW); use File::Path qw(remove_tree);
my ($use) = @ARGV;
sub out { print "$_[0]\n"; exit 0 }
sub kind { my @s = lstat($_[0]) or return ""; return -l _ ? "l" : -d _ ? "d" : -f _ ? "f" : "o"; }
out("error") unless defined $use && $use =~ /^use-[0-9]+$/;
my $home = $ENV{HOME} // "";
out("error") unless length $home && kind($home) ne "";
my $base = "$home/.bb-slots"; my $root = "$base/input-staging";
for my $d ($base, $root) {
  my $k = kind($d);
  out("unsafe-path") if $k ne "" && $k ne "d";
  mkdir($d, 0700) or out("error") if $k eq "";
}
my $dir = "$root/$use"; my $lockf = "$root/$use.lock";
my $lk = kind($lockf);
out("unsafe-path") if $lk ne "" && $lk ne "f";
sysopen(my $fh, $lockf, O_RDWR | O_CREAT | O_NOFOLLOW, 0600) or out("error");
flock($fh, LOCK_EX | LOCK_NB) or out("locked");
{ my @a = stat($fh); my @b = lstat($lockf); out("error") unless @a && @b && !-l _ && -f _ && $a[0] == $b[0] && $a[1] == $b[1]; }
sysseek($fh, 0, 0); truncate($fh, 0) or out("error"); defined(syswrite($fh, "done\n")) or out("error");
my $dk = kind($dir);
out("unsafe-path") if $dk ne "" && $dk ne "d";
if ($dk eq "d") {
  my $owner = "$dir/owner"; my $ok = kind($owner);
  if ($ok eq "f") {
    open(my $o, "<", $owner) or out("error"); my $text = join("", <$o>); close $o;
    out("owner-unconfirmed") unless $text =~ /^use=\Q$use\E$/m;
  } elsif ($ok eq "") {
    opendir(my $d, $dir) or out("error"); my @left = grep { $_ ne "." && $_ ne ".." && $_ ne "owner.tmp" } readdir $d; closedir $d;
    out("owner-unconfirmed") if @left;
  } else { out("unsafe-path") }
  my $err; remove_tree($dir, { error => \$err });
  out("error") if @{ $err || [] } || kind($dir) ne "";
  out("removed");
}
out("absent");
`;

const run = promisify(execFile);

/** One cleanup of a use's input copy on this machine; any failure to run it is `error`. */
export async function cleanInput(useId: string, home: string | undefined = process.env.HOME): Promise<InputCleanupResult> {
  if (!/^use-\d{1,18}$/.test(useId) || !home) return "error";
  try {
    const { stdout } = await run(process.platform === "darwin" ? "/usr/bin/perl" : "perl", ["-e", INPUT_CLEANER, useId], { timeout: 15_000, maxBuffer: 4096, env: { ...process.env, HOME: home } });
    const word = stdout.trim();
    return (INPUT_CLEANUP_RESULTS as readonly string[]).includes(word) ? word as InputCleanupResult : "error";
  } catch { return "error"; }
}
