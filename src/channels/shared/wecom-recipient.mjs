/** WeCom accepts multiple recipients and @all on its user endpoint. */
export function isWecomIndividual(sender) {
  return typeof sender === 'string' && sender.length > 0 && !/[|\s\p{Cc}]/u.test(sender) && !/^@all$/iu.test(sender);
}
